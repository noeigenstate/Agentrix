const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { assertLatency } = require('./helpers/latency-budget.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { diffStatsBetween, snapshot } = require('../electron/boundaries.cjs');
const { run, openDispatchMemory, readCodeFingerprint, startMemoryRun, startDetached, waitDetached, briefOf } = require('../integration/dispatch.cjs');
const { DetachedRuns } = require('../integration/dispatch-outbox.cjs');
const { readRoleBinding, roleResultServer } = require('../integration/role-artifacts.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');

const exec = promisify(execFile);

function fixture(t, { withGit = true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-memory-dispatch-')));
  const cwd = path.join(root, 'repo'), brief = path.join(root, 'brief.md'), out = path.join(root, 'answer.md');
  const connected = [];
  t.after(async () => {
    for (const close of connected.reverse()) close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.mkdirSync(cwd);
  fs.writeFileSync(brief, 'Implement the fix in src/protected.js.\n' + '详尽说明\n'.repeat(16));
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src/protected.js'), 'one\ntwo\n');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const initializeGit = () => {
    initMemoryTestGit(cwd);
    git('add', '--', 'src');
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base');
  };
  if (withGit) initializeGit();
  const env = dispatchEnvironment();
  const connect = () => {
    const memory = openDispatchMemory(cwd, { env });
    assert.equal(memory.available, true);
    connected.push(memory.close);
    return memory;
  };
  return { root, cwd, brief, out, git, initializeGit, env, connect };
}

function assignment(f, extras, allow, readOnly, seat = 'developer') {
  return ['claude', '--role', 'exec', '--title', 'Implement', '--model', 'sonnet', '--effort', 'high', '--permission', readOnly ? 'dontAsk' : 'acceptEdits',
    ...(seat ? ['--seat', seat] : []), ...allow.flatMap(file => ['--allow', file]), '--cwd', f.cwd, '--brief', f.brief, '--out', f.out, ...extras];
}

async function roleMcp(server, calls) {
  const child = spawn(process.execPath, server.args, { windowsHide: true, env: { ...dispatchEnvironment(), ...server.env } });
  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  const done = once(child, 'close');
  const lines = readline.createInterface({ input: child.stdout }), replies = [];
  const read = lines[Symbol.asyncIterator]();
  try {
    for (const [id, { name, args, before }] of calls.entries()) {
      await before?.();
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      const { value } = await read.next();
      assert.ok(value, Buffer.concat(errors).toString('utf8'));
      replies.push(JSON.parse(value));
    }
  } finally {
    child.stdin.end();
    assert.equal((await done)[0], 0, Buffer.concat(errors).toString('utf8'));
    lines.close();
  }
  return replies;
}

// A Claude role runs on main's Agent SDK broker; this stand-in for the control channel plays that broker. `work` gets the
// role's result server, a callback that reports the model late, and `record`, which turns a Claude Code user record into
// the broker's user-message event. The Virtual Lab (labMeter) still runs Claude Code itself, so it keeps a fake CLI.
async function dispatchFixture(f, extras, work, { allow = ['src/protected.js'], readOnly = false, seat, delayedModel = false, onEvent, ...overrides } = {}) {
  const events = [], timing = [];
  const session = randomUUID(), helper = require.resolve('../integration/dispatch.cjs');
  let workerError, modelPrompt;
  const answer = async (server, record) => {
    try { return await work?.(server, () => record({ type: 'assistant', session_id: session, message: { model: 'claude-sonnet-5-5' } }), record) ?? 0; }
    catch (error) { workerError = error; return 1; }
  };
  const options = { env: f.env, onEvent: event => { events.push(event); onEvent?.(event); }, onMemoryTiming: item => timing.push(item), ...overrides };
  let exitCode;
  if (overrides.labMeter) exitCode = await run(assignment(f, extras, allow, readOnly, seat), { ...options,
    resolveExecutable: (_agent, args) => ({ file: 'fixture-claude', args }),
    launch: (_file, args) => {
      const child = Object.assign(new EventEmitter(), {
        pid: process.pid, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      const file = args[args.indexOf('--mcp-config') + 1];
      const { mcpServers: { agentrix_role: server } } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const chunks = [];
      child.stdin.on('data', chunk => chunks.push(chunk));
      queueMicrotask(async () => {
        const record = value => child.stdout.write(JSON.stringify(value) + '\n');
        record({ type: 'system', subtype: 'init', session_id: session, ...(!delayedModel && { model: 'claude-sonnet-5-5' }) });
        const code = await answer(server, record);
        modelPrompt = Buffer.concat(chunks).toString('utf8');
        child.stdout.end(JSON.stringify({ type: 'result', session_id: session, result: 'Legacy answer' }) + '\n');
        child.stderr.end(); child.exitCode = code;
        child.emit('exit', child.exitCode, null); child.emit('close', child.exitCode, null);
      });
      return child;
    },
  });
  else {
    const bootstrap = path.join(f.root, 'bootstrap.json');
    fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: 'fixture', projectId: 'fixture', sessionKey: 'fixture', controlCapability: 'fixture' }));
    const dispatch = loadWithStubs(helper, (name, load) => path.basename(name) !== 'dispatch-control.cjs' ? load(name) : {
      connectDispatchControl: async ({ onEvent: deliver, runId }) => {
        const push = (type, payload = {}, extra = {}) => deliver({ type, payload, providerSessionId: session, turnId: 'turn', ...extra });
        const delivered = [];
        const record = value => {
          if (value.type === 'assistant') push('routing.updated', { observed: { model: value.message.model } });
          if (value.type === 'user') push('item.upsert', { kind: 'user-message', content: { clientMessageId: value.uuid } }, { itemId: value.uuid });
        };
        return { close() {}, async request(method, payload = {}) {
          if (method === 'control.finish') return { status: 'completed' };
          if (method === 'control.deliver') { delivered.push(payload.messageId); return 'queued'; }
          assert.equal(method, 'claude-sdk.run');
          modelPrompt = payload.prompt;
          push('path.changed', { selected: 'api' });
          push('turn.started', {});
          if (!delayedModel) push('routing.updated', { observed: { model: 'claude-sonnet-5-5' } });
          const code = await answer(roleResultServer(helper, runId, payload.roleResultFolder), record);
          for (const messageId of delivered) {
            push('input.receipt', { clientMessageId: messageId, status: 'delivered' });
            push('item.upsert', { kind: 'user-message', content: { clientMessageId: messageId } }, { itemId: messageId });
            push('input.receipt', { clientMessageId: messageId, status: 'consumed' });
          }
          push('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Legacy answer' } });
          push('turn.completed', { status: code ? 'failed' : 'completed' });
          return { status: code ? 'failed' : 'completed' };
        } };
      },
    });
    exitCode = await dispatch.run(assignment(f, extras, allow, readOnly, seat), { ...options, env: { ...f.env, AGENTRIX_BOOTSTRAP: bootstrap },
      resolveExecutable: () => assert.fail('a Claude role needs no CLI') });
  }
  if (workerError) throw workerError;
  return { exitCode, events, timing, modelPrompt, session };
}

const checkCommand = 'node --test tests/a.test.js';
const checkNote = 'AssertionError: expected 2 but got 3';
const checkLookup = command => ({ name: 'check_result', args: { command } });

test('release regression: a confirmed lost detached helper settles memory without replacing a normal handback', async t => {
  const f = fixture(t), memory = f.connect(), store = new DetachedRuns(path.join(f.root, 'detached'));
  const entries = [false, true].map(finished => {
    const id = randomUUID(), { task_id } = memory.writer.createRun({ run_id: id, title: 'Detached', description: 'Check the run' });
    memory.writer.confirmRun(id, { observed_model: 'fixture-model' });
    if (finished) memory.writer.finalizeRun({ run_id: id, reason: 'exit', answer: 'Handed back' });
    store.create({ id, cwd: f.cwd, createdAt: Date.now(), helperPid: 123 });
    return { id, task_id };
  });
  const options = { ids: entries.map(row => row.id), cwd: f.cwd, timeout: 0 };
  const wait = () => waitDetached(options, { store, env: f.env, alive: () => false, onEvent() {} });
  for (let attempt = 0; attempt < 2; attempt++) assert.equal(await wait(), 0);
  const [lost, handedBack] = entries.map(({ id }) => memory.reader.getEntry({ entity_type: 'run', entity_id: id }).data);
  assert.equal(lost.end_reason, 'lost');
  assert.ok(lost.ended_at);
  assert.equal(memory.reader.getMyTask({ runId: lost.id, taskId: lost.task_id }).status, 'failed');
  assert.equal(handedBack.end_reason, 'exit');
  assert.equal(handedBack.answer_text, 'Handed back');
});

test('release regression: an admission timeout settles a queued start only after the helper exit', async t => {
  const f = fixture(t), memory = f.connect(), store = new DetachedRuns(path.join(f.root, 'detached'));
  let id;
  store.observe = async () => null;
  memory.db.exec('BEGIN IMMEDIATE');
  try {
    const code = await startDetached(assignment(f, ['--detach'], ['src/protected.js'], false), { store, env: f.env, onEvent() {},
      launch: (_file, args) => {
        id = path.basename(args.at(-1), '.json');
        const started = startMemoryRun({ id, env: f.env, brief: Buffer.from('Detached task'),
          options: { cwd: f.cwd, title: 'Detached', role: 'exec', agent: 'claude', allow: [] } });
        assert.ok(started.taskId);
        started.memory.close();
        const child = new EventEmitter();
        child.unref = () => {};
        child.kill = () => queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
        queueMicrotask(() => child.emit('spawn'));
        return child;
      },
    });
    assert.equal(code, 1);
    assert.equal(store.read(id).settled, true);
  } finally { memory.db.exec('ROLLBACK'); }
  const replay = f.connect(), saved = replay.reader.getEntry({ entity_type: 'run', entity_id: id }).data;
  assert.equal(replay.db.spoolResult.failed, 0);
  assert.equal(saved.end_reason, 'unconfirmed');
  assert.equal(replay.reader.getMyTask({ runId: id, taskId: saved.task_id }).status, 'failed');
});

test('release regression: lost handback replays after earlier routing and respects a queued normal end', async t => {
  const f = fixture(t), memory = f.connect(), store = new DetachedRuns(path.join(f.root, 'detached'));
  const ids = [randomUUID(), randomUUID()];
  const queue = memory.deferWrites();
  for (const id of ids) {
    memory.writer.createRun({ run_id: id, title: 'Detached', description: 'Check the run' });
    queue.confirmRun(id, { observed_model: 'fixture-model' });
    store.create({ id, cwd: f.cwd, createdAt: Date.now(), helperPid: 123 });
  }
  queue.finalizeRun({ run_id: ids[1], reason: 'exit', answer: 'Normal handback in the queue' });
  assert.equal(await waitDetached({ ids, cwd: f.cwd, timeout: 0 }, { store, env: f.env, alive: () => false, onEvent() {} }), 0);
  const replay = f.connect();
  assert.deepEqual(replay.db.spoolResult, { applied: 4, failed: 0 });
  const runs = ids.map(entity_id => replay.reader.getEntry({ entity_type: 'run', entity_id }).data);
  assert.deepEqual(runs.map(row => row.end_reason), ['lost', 'exit']);
  assert.ok(runs.every(row => row.observed_model === 'fixture-model'));
});

for (const readOnly of [true, false]) test(`release regression: shared edits stay unattributed for a ${readOnly ? 'read-only' : 'writable'} role`, async t => {
  const f = fixture(t), memory = f.connect(), changed = 'src/peer.js';
  const delivery = await dispatchFixture(f, [], async server => {
    fs.writeFileSync(path.join(f.cwd, changed), 'Peer work\n');
    await roleMcp(server, [{ name: 'finish_role', args: { answer: 'Done', deadEnds: [], risks: [] } }]);
  }, { allow: readOnly ? [] : ['src/protected.js'], readOnly });
  const id = dispatchRunId(delivery), ended = delivery.events.find(event => event.type === 'dispatch.ended');
  assert.equal(ended.reason, 'exit');
  assert.deepEqual(ended.scope, { state: 'changed', count: 1, files: [changed] });
  const saved = memory.reader.getEntry({ entity_type: 'run', entity_id: id }).data;
  assert.equal(memory.reader.getMyTask({ runId: id, taskId: saved.task_id }).status, 'handed_back');
  assert.equal(memory.reader.fileHistory({ path: changed }).entries.length, 0);
  assert.equal(fs.readFileSync(path.join(f.cwd, changed), 'utf8'), 'Peer work\n');
});

test('release regression: a direct dispatch inherits the planned seat for the role tools', async t => {
  const f = fixture(t), memory = f.connect();
  const { task_id } = memory.writer.planTask({ title: 'Plan', description: 'Existing seat', seat: 'developer' });
  const delivery = await dispatchFixture(f, ['--task-id', task_id], async server => {
    const [, , runId, folder] = server.args;
    assert.equal((await readRoleBinding(folder, runId)).seat, 'developer');
    const [reply] = await roleMcp(server, [{ name: 'update_my_task', args: { status: 'running', note: 'Started on the planned seat' } }]);
    assert.deepEqual(JSON.parse(reply.result.content[0].text), { task_id, status: 'running' });
  }, { seat: null });
  const id = dispatchRunId(delivery);
  assert.equal(memory.reader.getMyTask({ runId: id, taskId: task_id }).seat, 'developer');
});

test('dispatch refuses a task already running, an unmet dependency and missing task references', async t => {
  const f = fixture(t), memory = f.connect(), missing = randomUUID();
  const { task_id } = memory.writer.createRun({ title: 'In progress', description: 'Already assigned' });
  const cases = [
    ['--task-id', task_id, 'memory.task_already_running', /already has a running role/],
    ['--depends-on', task_id, 'memory.unmet_dependency', /dependency has not been handed back/],
    ['--parent-task-id', missing, 'memory.unknown_record', /task, parent task, or a dependency could not be found/],
    ['--depends-on', missing, 'memory.unknown_record', /task, parent task, or a dependency could not be found/],
  ];
  for (const [flag, value, code, message] of cases) {
    const delivery = await dispatchFixture(f, [flag, value], () => assert.fail('A refused role was launched'));
    assert.equal(delivery.exitCode, 1);
    assert.equal(delivery.modelPrompt, undefined);
    const failure = delivery.events.find(event => event.type === 'dispatch.start-failed');
    assert.equal(failure?.code, code);
    assert.match(failure.message, message);
  }
  assert.equal(memory.db.prepare('SELECT count(*) AS count FROM runs').get().count, 1);
  assert.equal(memory.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 1);
});

test('release regression: delayed Claude routing records one dispatch start with the first reported model', async t => {
  const f = fixture(t), memory = f.connect();
  const delivery = await dispatchFixture(f, [], async (server, reportModel) => {
    const [, , runId, folder] = server.args;
    const binding = await readRoleBinding(folder, runId);
    assert.equal(memory.reader.getMyTask(binding).run.model, 'unreported');
    reportModel();
    assert.equal(memory.reader.getMyTask(binding).run.model, 'claude-sonnet-5-5');
  }, { delayedModel: true });
  const id = dispatchRunId(delivery);
  const starts = memory.db.prepare("SELECT actor_model FROM task_events WHERE run_id=? AND evidence_kind='dispatch_started'").all(id);
  assert.deepEqual(starts.map(row => row.actor_model), ['claude-sonnet-5-5']);
});

test('release regression: late routing and owner waits do not leave unreplayable writes after handback', async t => {
  const f = fixture(t), memory = f.connect(), session = randomUUID(), bootstrap = path.join(f.root, 'bootstrap.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: 'fixture', projectId: 'fixture', sessionKey: 'fixture', controlCapability: 'fixture' }));
  let deliver, runId;
  const push = (type, payload) => deliver({ type, payload, providerSessionId: session, turnId: 'turn' });
  const dispatch = loadWithStubs(require.resolve('../integration/dispatch.cjs'), (name, load) => {
    if (path.basename(name) !== 'dispatch-control.cjs') return load(name);
    return { connectDispatchControl: async ({ onEvent, runId: id }) => {
      deliver = onEvent;
      return { close() {}, async request(method, { roleResultFolder } = {}) {
        if (method === 'control.finish') return { status: 'completed' };
        assert.equal(method, 'claude-sdk.run');
        push('path.changed', { selected: 'terminal-worker' });
        push('turn.started', {});
        push('routing.updated', { observed: { model: 'claude-sonnet-5-5' } });
        push('worker.awaiting-owner', { detail: 'Decision needed' });
        const server = roleResultServer(require.resolve('../integration/dispatch.cjs'), id, roleResultFolder);
        await roleMcp(server, [{ name: 'finish_role', args: { answer: 'Done', deadEnds: [], risks: [] } }]);
        return { status: 'completed' };
      } };
    } };
  });
  memory.db.exec('BEGIN IMMEDIATE');
  try {
    const code = await dispatch.run(assignment(f, [], ['src/protected.js'], false), {
      env: { ...f.env, AGENTRIX_BOOTSTRAP: bootstrap }, resolveExecutable: () => assert.fail('broker needs no CLI'),
      onEvent(event) {
        if (event.type !== 'dispatch.ended') return;
        runId = event.id;
        push('worker.awaiting-owner', { detail: null });
        push('routing.updated', { observed: { model: 'claude-haiku-5-5' } });
      },
    });
    assert.equal(code, 0);
  } finally { memory.db.exec('ROLLBACK'); }
  const replay = f.connect();
  assert.equal(replay.db.spoolResult.failed, 0);
  const saved = replay.reader.getEntry({ entity_type: 'run', entity_id: runId }).data;
  assert.equal(saved.end_reason, 'exit');
  assert.equal(saved.observed_model, 'claude-sonnet-5-5');
});

test('release regression: a synchronous PRAGMA I/O failure closes the connection and keeps the dispatch spool', t => {
  const f = fixture(t), memory = f.connect(), exec = memory.db.exec;
  let failedDb;
  t.mock.method(Object.getPrototypeOf(memory.db), 'exec', function (sql) {
    if (sql !== 'PRAGMA synchronous=NORMAL') return exec.call(this, sql);
    failedDb = this;
    throw Object.assign(new Error('Fixture disk I/O error'), { errcode: 10 });
  });
  let opened;
  try {
    opened = openDispatchMemory(f.cwd, { env: f.env, dispatch: true });
    assert.equal(failedDb.isOpen, false);
    assert.equal(opened.available, false);
    const result = opened.writer.createRun({ run_id: randomUUID(), title: 'Queued', description: 'Keep the assignment' });
    assert.equal(result.spooled, true);
    assert.ok(fs.existsSync(result.file));
  } finally {
    opened?.close();
    if (failedDb?.isOpen) failedDb.close();
  }
});

test('release regression: both brief sizes preserve owner rules and project paths end at whole items', t => {
  const f = fixture(t), memory = f.connect();
  seedProtection(memory);
  const peerPaths = ['tests/' + 'long-name-'.repeat(8) + 'end.test.cjs', 'tests/complete-peer-name.test.cjs'];
  const deps = Array.from({ length: 6 }, (_, i) => {
    const { run_id, task_id } = memory.writer.createRun({ title: 'Dependency ' + i + ' a'.repeat(75), description: 'Already done' });
    memory.writer.finalizeRun({ run_id, reason: 'exit' });
    return task_id;
  });
  for (const label of ['First', 'Second']) memory.writer.confirmRule({ kind: 'owner', evidence: `ipc:memory:rule-confirm:${label}` },
    { title: label, body: 'Policy text. '.repeat(43) + label + ' rule ends here.', scope: 'project' });
  const peer = memory.writer.planTask({ title: 'Peer task', description: 'Elsewhere', allow: peerPaths });
  memory.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 60_000, peer.task_id);
  const brief = Buffer.from('Keep the full card');
  for (const small of [false, true]) {
    const started = startMemoryRun({ id: randomUUID(), brief, env: f.env,
      options: { cwd: f.cwd, small, title: 'Test the entire card', role: 'exec', dependsOn: deps, allow: ['src/protected.js'] } });
    try {
      const card = started.memoryContext;
      assert.ok(Buffer.byteLength(card) <= (small ? 1536 : 4096));
      assert.match(card, /## Owner rules\n/);
      assert.match(card, /Allowed files src\/protected\.js/);
      assert.match(card, /rule ends here\./);
      if (!small) {
        assert.match(card, /First rule ends here\./);
        assert.match(card, /Second rule ends here\./);
        const board = card.split('## Project tasks\n')[1];
        const peer = board.split('\n').find(line => line.endsWith(' | Peer task'));
        const paths = peer.split(' | ')[3];
        assert.ok(paths.includes(peerPaths[0]));
        for (const token of paths.match(/tests\/[^,\s]+/g)) assert.ok(peerPaths.includes(token), token);
      }
    } finally { started.memory.close(); }
  }
});

test('dispatch cards include the two newest role findings once within their UTF-8 budgets', t => {
  const f = fixture(t), { writer } = f.connect();
  const findings = ['Oldest observation', 'Previous handback detail', 'Matching finding for this task'];
  for (const [index, body] of findings.entries()) {
    writer.appendTimeline({ id: 'finding-' + index, kind: 'role_finding', speaker_kind: 'role', provenance: 'finish_role', body, occurred_at: 100 + index });
  }
  for (const [small, budget] of [[false, 4096], [true, 1536]]) {
    const started = startMemoryRun({ id: randomUUID(), brief: Buffer.from('Matching finding'), env: f.env,
      options: { cwd: f.cwd, small, title: 'Synthetic card', role: 'exec', allow: [] } });
    try {
      const card = started.memoryContext;
      assert.ok(Buffer.byteLength(card) <= budget);
      assert.match(card, /## Recent role findings\n/);
      assert.equal(card.includes('## Related checks and fixes'), !small);
      assert.equal(card.split(findings[1]).length, 2);
      assert.equal(card.split(findings[2]).length, 2);
      assert.equal(card.includes(findings[0]), false);
    } finally { started.memory.close(); }
  }
});

function dispatchRunId(delivery) {
  assert.equal(delivery.exitCode, 0, JSON.stringify(delivery.events));
  return delivery.events.find(event => event.type === 'dispatch.started').id;
}

async function reportCheck(server, { command = checkCommand, lookup = false, result = 'fail' } = {}) {
  const replies = await roleMcp(server, [
    ...(lookup ? [checkLookup(command)] : []),
    { name: 'finish_role', args: { answer: 'Checked the change.', deadEnds: [], risks: [], verification: { ran: [{ command, result, note: checkNote }], unverified: [] } } },
  ]);
  assert.deepEqual(JSON.parse(replies.at(-1).result.content[0].text), { saved: true, calls: 1 });
}

test('memory gap 1: a read-only role failure reaches unrelated tasks on the same code', async t => {
  const f = fixture(t), memory = f.connect();
  const tested = await dispatchFixture(f, [], server => reportCheck(server, { lookup: true }), { readOnly: true, allow: [] });
  const runId = dispatchRunId(tested);
  const scope = memory.db.prepare('SELECT read_only,allow_globs_json FROM runs WHERE id=?').get(runId);
  assert.deepEqual({ ...scope }, { read_only: 1, allow_globs_json: '[]' });
  assert.equal(memory.db.prepare('SELECT count(*) AS n FROM changes WHERE run_id=?').get(runId).n, 0);
  assert.equal(memory.db.prepare('SELECT count(*) AS n FROM check_files').get().n, 0);
  for (const small of [false, true]) {
    const next = await dispatchFixture(f, small ? ['--small'] : [], undefined, { allow: [small ? 'src/protected.js' : 'src/**'] });
    assert.match(next.modelPrompt, /Failed check node --test tests\/a\.test\.js \| AssertionError: expected 2 but got 3/);
    assert.ok(next.timing.find(item => item.phase === 'start').bytes <= (small ? 1536 : 4096));
  }
});

test('memory gap 2: checks without a prior lookup are reusable and show inferred code state after edits', async t => {
  const f = fixture(t);
  const state = readCodeFingerprint(f.cwd);
  const first = await dispatchFixture(f, [], server => reportCheck(server), { readOnly: true, allow: [] });
  const firstRun = dispatchRunId(first);
  const edited = await dispatchFixture(f, [], async server => {
    const [reply] = await roleMcp(server, [checkLookup(checkCommand)]);
    const result = JSON.parse(reply.result.content[0].text);
    assert.equal(result.found, true);
    assert.equal(result.check.run_id, firstRun);
    assert.equal(result.check.code_fingerprint, state);
    assert.equal(result.check.code_fingerprint_inferred, 0);
    fs.appendFileSync(path.join(f.cwd, 'src/protected.js'), 'modified\n');
    await reportCheck(server, { command: 'node --test edited' });
  });
  const editedState = readCodeFingerprint(f.cwd);
  assert.notEqual(editedState, state);
  const next = await dispatchFixture(f, ['--small'], async server => {
    const [reply] = await roleMcp(server, [checkLookup('node --test edited')]);
    const result = JSON.parse(reply.result.content[0].text);
    assert.equal(result.found, true);
    assert.equal(result.check.run_id, dispatchRunId(edited));
    assert.equal(result.check.code_fingerprint, editedState);
    assert.equal(result.check.code_fingerprint_inferred, 1);
  });
  assert.match(next.modelPrompt, /Failed check node --test edited[^\n]*inferred code state/i);
});

test('memory gap 3: task dependencies do not bring failures from older code into a brief', async t => {
  const f = fixture(t), memory = f.connect();
  const tested = await dispatchFixture(f, [], server => reportCheck(server, { lookup: true }), { readOnly: true, allow: [] });
  const taskId = memory.db.prepare('SELECT task_id FROM runs WHERE id=?').get(dispatchRunId(tested)).task_id;
  const file = path.join(f.cwd, 'src/protected.js'), original = fs.readFileSync(file);
  fs.appendFileSync(file, 'changed after testing\n');
  const next = await dispatchFixture(f, ['--depends-on', taskId]);
  assert.match(next.modelPrompt, /Depends on .*handed_back/);
  assert.doesNotMatch(next.modelPrompt, /Failed check node --test tests\/a\.test\.js/);
  fs.writeFileSync(file, original);
  const reverted = await dispatchFixture(f, ['--small', '--depends-on', taskId]);
  assert.match(reverted.modelPrompt, /Failed check node --test tests\/a\.test\.js/);
});

test('memory gap 4: spacing and a leading path prefix do not hide a failed protection check', async t => {
  const f = fixture(t), memory = f.connect(), actor = { kind: 'orchestrator' };
  const bug = memory.writer.reportBug(actor, { title: 'Protect rounding', description: 'Keep the final cent', files: ['src/protected.js'] });
  memory.writer.updateBug(actor, { ...bug, status: 'fixed', protection_commands: [checkCommand] });
  const variant = '  node\t--test   ./tests/a.test.js  ';
  const unrelated = await dispatchFixture(f, [], server => reportCheck(server, { command: 'node --test ../tests/a.test.js' }));
  const delivery = await dispatchFixture(f, [], server => reportCheck(server, { command: variant }));
  const runId = dispatchRunId(delivery);
  const { task_id: taskId } = memory.db.prepare('SELECT task_id FROM runs WHERE id=?').get(runId);
  const [regression, ...others] = memory.reader.getEntry({ entity_type: 'bug', entity_id: bug.bug_id }).data.regressions;
  assert.equal(regression?.run_id, runId);
  assert.equal(others.length, 0);
  assert.equal(memory.reader.getMyTask({ runId, taskId }).status, 'changes_requested');
  assert.equal(memory.db.prepare('SELECT command FROM checks WHERE id=?').get(regression.check_id).command, variant);
  assert.notEqual(regression.run_id, dispatchRunId(unrelated));
});

test('memory gap 5: a damaged database recovers dispatch handbacks committed after the last backup', async t => {
  const f = fixture(t);
  const memory = openDispatchMemory(f.cwd, { env: f.env });
  const { dbPath, db: { backupDir } } = memory;
  let runId, taskId;
  const counts = db => ['tasks', 'runs', 'checks'].map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  try {
    await dispatchFixture(f, [], server => reportCheck(server, { result: 'pass' }));
    await exportBackupJsonl(memory.db, backupDir);
    const delivery = await dispatchFixture(f, [], server => reportCheck(server, { lookup: true }));
    runId = dispatchRunId(delivery);
    taskId = memory.db.prepare('SELECT task_id FROM runs WHERE id=?').get(runId).task_id;
    assert.deepEqual(counts(memory.db), [2, 2, 2]);
  } finally { memory.close(); }
  const fd = fs.openSync(dbPath, 'r+');
  try { fs.writeSync(fd, Buffer.alloc(4096, 0xa5), 0, 4096, 0); } finally { fs.closeSync(fd); }
  const recovered = await rebuildFromBackup(dbPath, backupDir);
  const rebuilt = f.connect();
  assert.ok(recovered.usedBackup);
  assert.equal(recovered.pendingFailed, 0);
  assert.deepEqual(counts(rebuilt.db), [2, 2, 2]);
  assert.equal(rebuilt.reader.getMyTask({ taskId, runId }).status, 'handed_back');
  assert.equal(rebuilt.reader.getEntry({ entity_type: 'check', entity_id: 'run-check:' + runId + ':0' }).data.summary, checkNote);
});

test('memory gap 6: a separate process holding the database lock cannot stall dispatch admission', async t => {
  const f = fixture(t), memory = f.connect(), id = randomUUID();
  const script = `
    const { startMemoryRun } = require(process.argv[1]);
    const [, , cwd, id] = process.argv;
    const at = Date.now(), begin = performance.now();
    Date.now = () => at;
    const started = startMemoryRun({ id, env: process.env, notice: () => {}, brief: Buffer.from('Check'),
      options: { cwd, title: 'Check', role: 'review', agent: 'claude', allow: [], readOnly: true } });
    if (!started.memoryRun) throw new Error('Role admission missing');
    process.stdout.write(String(performance.now() - begin));
    started.writeMemory('confirmRun', id, { observed_model: 'fixture-model' });
    started.writeMemory('finalizeRun', { run_id: id, reason: 'exit', checks: [{ command: 'node --test', status: 'pass' }] });
    started.memory.close();
  `;
  memory.db.exec('BEGIN EXCLUSIVE');
  try {
    const { stdout } = await exec(process.execPath, ['-e', script, require.resolve('../integration/dispatch.cjs'), f.cwd, id],
      { env: f.env, windowsHide: true, timeout: 2000 });
    t.diagnostic('Database lock admission took ' + Number(stdout).toFixed(1) + ' ms');
    assert.equal(memory.db.prepare('SELECT id FROM runs WHERE id=?').get(id), undefined);
  } finally { memory.db.exec('ROLLBACK'); }
  const reopened = f.connect();
  assert.equal(reopened.db.spoolResult.applied, 3);
  const saved = reopened.reader.getEntry({ entity_type: 'run', entity_id: id }).data;
  assert.equal(saved.end_reason, 'exit');
  assert.equal(saved.observed_model, 'fixture-model');
  assert.equal(reopened.db.prepare('SELECT status FROM checks WHERE run_id=?').get(id).status, 'pass');
});

function seedProtection(memory) {
  const { task_id: taskId } = memory.writer.planTask({
    title: 'Protect the old fix', description: 'Stop this defect from returning', seat: 'reviewer', allow: ['src/protected.js'],
  });
  const runId = randomUUID();
  memory.writer.createRun({ run_id: runId, task_id: taskId, seat: 'reviewer', agent: 'claude' });
  memory.writer.finalizeRun({ run_id: runId, reason: 'exit', checks: [{ command: 'node --test old', status: 'fail', summary: 'Former crash detail' }] });
  const actor = { kind: 'orchestrator' };
  const { bug_id: bugId } = memory.writer.reportBug(actor, { title: 'Old crash', description: 'The protected fix', files: ['src/protected.js'] });
  memory.writer.updateBug(actor, { bug_id: bugId, status: 'fixed', protection_commands: ['node --test guard'] });
  return { taskId, bugId };
}

test('dispatch attaches task, dependency, previous failure and protection evidence, and records handback in SQLite', async t => {
  const f = fixture(t), memory = f.connect();
  const { taskId: upstream, bugId } = seedProtection(memory);
  const { task_id: taskId } = memory.writer.planTask({ title: 'Current task', description: 'Implement', depends_on: [upstream] });
  let binding, expectedFingerprint;
  const delivery = await dispatchFixture(f, ['--task-id', taskId], async server => {
    const [, , runId, folder] = server.args;
    binding = await readRoleBinding(folder, runId);
    assert.equal(binding.taskId, taskId);
    assert.equal(memory.reader.getMyTask(binding).status, 'running');
    const [, check, reply] = await roleMcp(server, [
      { name: 'check_result', args: { command: 'node --test previous-state' } },
      { name: 'check_result', args: { command: 'node --test guard' }, before() {
        fs.writeFileSync(path.join(f.cwd, 'src/protected.js'), 'one\nreplacement\nanother line\n');
        expectedFingerprint = readCodeFingerprint(f.cwd);
      } },
      { name: 'finish_role', args: {
        answer: 'Rolled into the report.', findings: ['Watch the protected calls'], deadEnds: [], risks: [],
        verification: { ran: [{ command: 'node --test guard', result: 'fail', note: 'Guard reproduces the crash' },
          { command: 'node --test previous-state', result: 'pass', note: 'Ran before the edit' }], unverified: ['Native GUI'] },
      } },
    ]);
    assert.deepEqual(JSON.parse(check.result.content[0].text), { found: false, code_fingerprint: expectedFingerprint, check: null });
    assert.deepEqual(JSON.parse(reply.result.content[0].text), { saved: true, calls: 1 });
  });
  assert.equal(delivery.exitCode, 0);
  assert.match(delivery.modelPrompt, /Depends on .*handed_back/);
  // A dependency keeps my_task and task_board in the hint; no check is saved at this code state, so check_result is not named.
  assert.match(delivery.modelPrompt, /That is every record related to this task; use memory_search, memory_get, file_history, my_task or task_board only for more detail\./);
  assert.doesNotMatch(delivery.modelPrompt, /check_result|check\.reusable/);
  assert.match(delivery.modelPrompt, /Failed check node --test old \| Former crash detail/);
  assert.match(delivery.modelPrompt, /Fixed issue Old crash \| node --test guard/);
  const saved = memory.reader.getEntry({ entity_type: 'run', entity_id: binding.runId }).data;
  assert.equal(saved.answer_text, 'Rolled into the report.');
  assert.equal(saved.observed_model, 'claude-sonnet-5-5');
  assert.equal(saved.provider_session_id, delivery.session);
  assert.equal(saved.base_commit, f.git('rev-parse', 'HEAD'));
  assert.equal(saved.brief_text, fs.readFileSync(f.brief, 'utf8'));
  const entry = memory.reader.fileHistory({ path: 'src/protected.js' }).entries.find(row => row.run_id === binding.runId);
  assert.equal(entry, undefined);
  const found = memory.reader.findCheckResult({ command: 'node --test guard', code_fingerprint: expectedFingerprint });
  assert.equal(found.run_id, binding.runId);
  assert.equal(found.summary, 'Guard reproduces the crash');
  assert.equal(found.code_fingerprint_inferred, 1);
  const previous = memory.reader.findCheckResult({ command: 'node --test previous-state', code_fingerprint: expectedFingerprint });
  assert.equal(previous.code_fingerprint_inferred, 1);
  assert.equal(previous.summary, 'Ran before the edit');
  const issue = memory.reader.getEntry({ entity_type: 'bug', entity_id: bugId }).data;
  assert.deepEqual(issue.regressions.map(({ run_id, seat, model }) => [run_id, seat, model]), [[binding.runId, 'developer', 'claude-sonnet-5-5']]);
  assert.equal(memory.reader.getMyTask(binding).status, 'changes_requested');
  assert.equal(memory.reader.getMyTask(binding).realized_state, 'regressed');
  assert.equal(fs.readFileSync(f.out, 'utf8'), 'Rolled into the report.');
  assert.equal(saved.end_reason, 'exit');
  assert.deepEqual(JSON.parse(saved.findings_json), ['Watch the protected calls']);
  assert.equal(fs.existsSync(projectTeam(f.cwd).journal), false);
});

test('dispatch records input and control receipt facts and replays them after a database lock', async t => {
  for (const busy of [false, true]) await t.test(busy ? 'busy' : 'writable', { timeout: 15000 }, async t => {
    const f = fixture(t), memory = f.connect(), queued = Promise.withResolvers();
    const inputId = randomUUID(), control = { id: randomUUID(), at: Date.now(), text: 'Continue with this correction' };
    let runId, delivery;
    try {
      delivery = await dispatchFixture(f, [], async (server, _reportModel, record) => {
        if (runId) return;
        runId = server.args[2];
        if (busy) memory.db.exec('BEGIN IMMEDIATE');
        record({ type: 'user', uuid: inputId, message: { content: 'Task brief' } });
        await projectTeam(f.cwd).queueControl(runId, control);
        await queued.promise;
      }, { onEvent: event => {
        if (event.type === 'dispatch.intervention' && event.messageId === control.id && event.status === 'queued') queued.resolve();
      } });
      if (busy) {
        assert.ok(delivery.events.some(event => event.code === 'memory_write_spooled' && event.detail === 'run_fact'));
        const folder = path.join(memory.dir, 'pending-writes');
        const writes = fs.readdirSync(folder).map(name => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
        assert.ok(writes.some(write => write.op === 'run_fact' && write.payload.args[0].entryId === `u:${inputId}`));
      }
    } finally { if (memory.db.isTransaction) memory.db.exec('ROLLBACK'); }
    assert.equal(delivery.exitCode, 0);
    const reopened = f.connect();
    const facts = reopened.db.prepare('SELECT fact_json FROM run_facts WHERE run_id=? ORDER BY occurred_at, rowid').all(runId)
      .map(row => JSON.parse(row.fact_json));
    const input = facts.find(fact => fact.type === 'dispatch-input');
    assert.deepEqual(input, { type: 'dispatch-input', id: runId, sessionId: delivery.session, entryId: `u:${inputId}`,
      inputId, origin: 'planner', ownerMessageIds: [], at: input.at });
    const receipts = facts.filter(fact => fact.type === 'control-receipt');
    assert.deepEqual(receipts.map(fact => fact.status), ['queued', 'delivered', 'consumed']);
    assert.deepEqual(receipts.map(({ messageId, status, at }) => ({ messageId, status, at })), delivery.events
      .filter(event => event.type === 'dispatch.intervention').map(({ messageId, status, at }) => ({ messageId, status, at })));
    assert.equal(reopened.writer.run_fact(input).added, 0);
  });
});

test('lab dispatch emits input and rejection facts without opening project memory', { timeout: 15000 }, async t => {
  const f = fixture(t), queued = Promise.withResolvers(), frames = [];
  const control = { id: randomUUID(), at: Date.now(), text: 'Retry this input' };
  const inputId = randomUUID();
  let runId;
  const delivery = await dispatchFixture(f, [], async (server, _reportModel, record) => {
    if (runId) return 1;
    runId = server.args[2];
    record({ type: 'user', uuid: inputId, message: { content: 'Task brief' } });
    await projectTeam(f.cwd).queueControl(runId, control);
    await queued.promise;
  }, {
    labMeter: event => {
      frames.push(event);
      if (event.type === 'dispatch-receipt' && event.status === 'queued') queued.resolve();
    },
    openMemory: () => assert.fail('Lab dispatch opened project memory'),
  });
  assert.equal(delivery.exitCode, 1);
  assert.ok(frames.some(event => event.type === 'dispatch-input' && event.entryId === `u:${inputId}` && event.origin === 'planner'));
  const rejected = frames.find(event => event.type === 'dispatch-receipt' && event.status === 'rejected');
  assert.deepEqual(rejected, { type: 'dispatch-receipt', id: runId, messageId: control.id, status: 'rejected',
    reason: 'worker_ended_without_resume', at: rejected.at });
  assert.ok(Number.isSafeInteger(rejected.at));
  assert.equal(fs.existsSync(path.join(projectTeam(f.cwd).directory, 'memory.db')), false);
});

test('the local stop command queues a control and records the same fact', async t => {
  const f = fixture(t), memory = f.connect(), team = projectTeam(f.cwd, true), id = randomUUID();
  team.register({ cwd: f.cwd, title: 'Fixture', role: '执行', agent: 'claude', model: 'sonnet', allow: [] }, id);
  t.after(() => team.release(id));
  const inbox = new RunInbox(team, id);
  await inbox.open();
  assert.equal(await run(['stop', id, '--cwd', f.cwd, '--reason', 'Owner cancelled', '--no-resume'], { env: f.env, stdout: { write() {} } }), 0);
  const [control] = await inbox.take();
  const { fact_json } = memory.db.prepare('SELECT fact_json FROM run_facts WHERE run_id=?').get(id);
  assert.deepEqual(JSON.parse(fact_json), { type: 'stop', id, messageId: control.id, at: control.at, reason: 'Owner cancelled', noResume: true });
  assert.equal(fs.existsSync(team.journal), false);
});

test('a local stop writes to SQLite if its memory queue cannot accept a file', async t => {
  const f = fixture(t), memory = f.connect(), team = projectTeam(f.cwd, true), id = randomUUID();
  team.register({ cwd: f.cwd, title: 'Fixture', role: 'build', agent: 'claude', model: 'sonnet', allow: [] }, id);
  t.after(() => team.release(id));
  const inbox = new RunInbox(team, id);
  await inbox.open();
  fs.writeFileSync(path.join(team.directory, 'pending-writes'), 'Queue unavailable');
  const events = [];
  const code = await run(['stop', id, '--cwd', f.cwd, '--reason', 'Planner requested'], { env: f.env, onEvent: event => events.push(event) });
  assert.equal(code, 0);
  const [control] = await inbox.take();
  assert.deepEqual(memory.reader.listRunFacts({ runId: id }), [{ type: 'stop', id, messageId: control.id, at: control.at, reason: 'Planner requested' }]);
  assert.equal(events.some(event => event.code === 'memory_write_unavailable'), false);
});

test('an unreadable database replays the handback, regression and task status together', async t => {
  const f = fixture(t), memory = f.connect();
  const { bugId } = seedProtection(memory);
  const writer = memory.deferWrites();
  const answer = 'Saved the failed protection check.';
  const output = await dispatchFixture(f, [], async server => {
    const [reply] = await roleMcp(server, [{ name: 'finish_role', args: { answer, deadEnds: [], risks: [], verification: { ran: [
      { command: 'node --test other', result: 'fail', note: 'Unrelated failure' },
      { command: 'node --test guard', result: 'fail', note: 'The crash returned' },
    ], unverified: [] } } }]);
    assert.equal(JSON.parse(reply.result.content[0].text).saved, true);
  }, {
    openMemory: () => ({ available: false, reason: 'node_sqlite_unavailable', writer }),
  });
  assert.equal(output.exitCode, 0);
  assert.ok(output.events.some(event => event.code === 'memory_write_spooled' && event.detail === 'finalizeRun'));
  assert.equal(fs.readFileSync(f.out, 'utf8'), answer);
  const dir = path.join(memory.dir, 'pending-writes');
  assert.ok(fs.readdirSync(dir).length >= 3);
  const runId = output.events.find(event => event.type === 'dispatch.started').id;
  assert.equal(memory.db.prepare('SELECT id FROM runs WHERE id=?').get(runId), undefined);
  const reopened = f.connect();
  const saved = reopened.reader.getEntry({ entity_type: 'run', entity_id: runId }).data;
  assert.equal(saved.observed_model, 'claude-sonnet-5-5');
  assert.equal(saved.answer_text, answer);
  assert.equal(saved.end_reason, 'exit');
  const checkId = 'run-check:' + runId + ':1';
  const [regression] = reopened.reader.getEntry({ entity_type: 'bug', entity_id: bugId }).data.regressions;
  assert.equal(regression.check_id, checkId);
  const task = reopened.reader.getMyTask({ runId, taskId: saved.task_id });
  assert.equal(task.status, 'changes_requested');
  assert.equal(task.realized_state, 'regressed');
  const event = reopened.db.prepare('SELECT evidence_ref FROM task_events WHERE run_id=? AND to_status=?').get(runId, 'changes_requested');
  assert.equal(event.evidence_ref, checkId);
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('a busy database buffers handback without waiting for the write lock', async t => {
  const f = fixture(t), memory = f.connect();
  const { bugId } = seedProtection(memory);
  let binding, delivery;
  try {
    delivery = await dispatchFixture(f, [], async server => {
      const [, , runId, folder] = server.args;
      binding = await readRoleBinding(folder, runId);
      memory.db.exec('BEGIN IMMEDIATE');
      const [, reply] = await roleMcp(server, [
        { name: 'check_result', args: { command: 'node --test guard' } },
        { name: 'finish_role', args: { answer: 'Complete', deadEnds: [], risks: [],
          verification: { ran: [{ command: 'node --test guard', result: 'fail', note: 'Crash restored' }], unverified: [] } } },
      ]);
      assert.equal(JSON.parse(reply.result.content[0].text).saved, true);
    });
    assert.equal(memory.reader.getMyTask(binding).run.ended_at, null);
  } finally { if (memory.db.isTransaction) memory.db.exec('ROLLBACK'); }
  assert.equal(delivery.exitCode, 0);
  assert.ok(delivery.events.some(event => event.code === 'memory_write_spooled' && event.detail === 'finalizeRun'));
  assert.equal(fs.readFileSync(f.out, 'utf8'), 'Complete');
  const reopened = f.connect();
  assert.equal(reopened.reader.getMyTask(binding).status, 'changes_requested');
  assert.equal(reopened.reader.getEntry({ entity_type: 'bug', entity_id: bugId }).data.regressions[0].run_id, binding.runId);
});

test('after Git initialization the desktop and a dispatched role continue using the standalone database', async t => {
  const f = fixture(t, { withGit: false });
  const project = { id: 'fixture', kind: 'local', path: f.cwd };
  const standalone = resolveDbPath(f.cwd, { create: true });
  assert.equal(standalone.isGit, false);
  f.initializeGit();
  const db = openMemoryDb(standalone.dbPath);
  assert.equal(db.available, true, db.reason);
  db.close();
  const mainMemory = createMainMemory({ userData: path.join(f.root, 'profile') });
  try {
    const write = await mainMemory.openProjectMemory(project, 'write', { entries: [
      { id: 'earlier-request', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Keep the earlier request.' },
    ] });
    assert.equal(write.available, true);
    let binding;
    const output = await dispatchFixture(f, [], async server => {
      const [, , runId, folder] = server.args;
      binding = await readRoleBinding(folder, runId);
      await roleMcp(server, [{ name: 'finish_role', args: { answer: 'Done', deadEnds: [], risks: [] } }]);
    });
    assert.equal(output.exitCode, 0);
    assert.equal(binding.dbPath, path.join(f.cwd, '.agentrix', 'memory.db'));
    assert.equal(fs.existsSync(path.join(projectTeam(f.cwd).directory, 'memory.db')), false);
    f.git('check-ignore', '-q', '.agentrix/memory.db');
    const handoff = await mainMemory.openProjectMemory(project, 'handoff', { folderLabel: 'Fixture' });
    assert.match(handoff.markdown, /Keep the earlier request\./);
    assert.match(handoff.markdown, /handed_back \| Implement/);
  } finally { await mainMemory.flush(); }
});

test('a Claude role in an SSH project runs through the desktop’s control and opens no memory store on the server', async t => {
  const f = fixture(t);
  f.env.AGENTRIX_REMOTE_ROLE_TOOLS = '1';
  let started = false;
  const delivery = await dispatchFixture(f, [], () => { started = true; return 0; },
    { openMemory: () => assert.fail('An SSH dispatch opened SQLite') });
  assert.equal(started, true);
  assert.equal(delivery.exitCode, 0, JSON.stringify(delivery.events.filter(event => event.type !== 'dispatch.running')));
  assert.equal(delivery.events.some(event => event.type === 'dispatch.start-failed'), false);
});

test('diff counts compare preexisting dirty bytes and retain unknown line counts for binary files', t => {
  const f = fixture(t), file = 'src/protected.js', dirty = Buffer.from('preexisting\none\ntwo\n');
  fs.writeFileSync(path.join(f.cwd, file), dirty);
  const before = snapshot(f.cwd);
  fs.writeFileSync(path.join(f.cwd, file), 'preexisting\none\nreplacement\n');
  fs.writeFileSync(path.join(f.cwd, 'binary.dat'), Buffer.from([0, 1, 2]));
  const stats = diffStatsBetween(before, snapshot(f.cwd), new Map([[file, dirty]]));
  assert.deepEqual(stats.map(({ file_path, op, lines_added, lines_deleted }) => [file_path, op, lines_added, lines_deleted]),
    [['binary.dat', 'A', null, null], [file, 'M', 1, 1]]);
});

function percentile95(values) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1];
}

test('database context stays bounded for regular and small roles and meets dispatch and handback latency budgets', t => {
  const f = fixture(t), memory = f.connect();
  const { taskId } = seedProtection(memory);
  const title = '计划任务需要继续处理'.repeat(15), body = '详尽的开发说明'.repeat(128);
  for (let i = 0; i < 18; i++) memory.writer.planTask({ title: title + i, description: body, allow: ['src/protected.js'] });
  memory.writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:fixture' }, { title, body, scope: 'project' });
  const { cwd, env } = f;
  const brief = fs.readFileSync(f.brief), head = { commit: f.git('rev-parse', 'HEAD') };
  const metrics = [];
  for (const small of [false, true]) {
    const starts = [], admissions = [], endings = [], bytes = [], opens = [], writes = [], reads = [], fingerprints = [];
    const options = { cwd, small, title: 'Implement', role: 'exec', seat: 'developer', agent: 'claude', allow: ['src/protected.js'], dependsOn: [taskId] };
    const measuredOpen = (folder, options) => {
      const begin = performance.now(), connection = openDispatchMemory(folder, options);
      opens.push(performance.now() - begin);
      const create = connection.writer.createRun, read = connection.reader.getMyTask;
      connection.writer.createRun = input => {
        const start = performance.now(), result = create(input);
        writes.push(performance.now() - start);
        return result;
      };
      connection.reader.getMyTask = input => {
        const start = performance.now(), result = read(input);
        reads.push(performance.now() - start);
        return result;
      };
      return connection;
    };
    const measuredFingerprint = (...args) => {
      const at = performance.now(), fingerprint = readCodeFingerprint(...args);
      fingerprints.push(performance.now() - at);
      return fingerprint;
    };
    for (let i = 0; i < 40; i++) {
      const id = randomUUID(), begin = performance.now();
      const started = startMemoryRun({ options, brief, head, env, id, openMemory: measuredOpen, fingerprint: measuredFingerprint });
      const elapsed = performance.now() - begin;
      starts.push(elapsed);
      admissions.push(elapsed - opens.at(-1) - fingerprints.at(-1));
      try {
        assert.ok(started.taskId);
        assert.match(started.memoryContext, /Former crash detail/);
        assert.match(started.memoryContext, /Fixed issue Old crash \| node --test guard/);
        bytes.push(Buffer.byteLength(started.memoryContext));
        const end = performance.now();
        started.writeMemory('finalizeRun', {
          run_id: id, task_id: started.taskId, reason: 'exit', answer: 'Done', findings: ['Verified the modified path'],
          checks: [{ command: 'node --test focused', status: 'pass', summary: 'Passed' }],
          change: { files: [{ file_path: 'src/protected.js', op: 'M', lines_added: 1, lines_deleted: 1, in_scope: true }] },
        });
        endings.push(performance.now() - end);
      } finally { started.memory.close(); }
    }
    const max = Math.max(...bytes), admission = percentile95(admissions), finalize = percentile95(endings);
    // Keep the database budget separate from opening the connection and reading the checkout.
    t.diagnostic(JSON.stringify({ small, samples: starts.length, minBytes: Math.min(...bytes), maxBytes: max,
      admissionP95: admission, fullStartP95: percentile95(starts), finalizeP95: finalize,
      openP95: percentile95(opens), createP95: percentile95(writes), contextP95: percentile95(reads), fingerprintP95: percentile95(fingerprints) }));
    assert.ok(max > 0 && max <= (small ? 1536 : 4096));
    metrics.push({ small, admission, finalize });
  }
  for (const { small, admission, finalize } of metrics) {
    const kind = small ? 'Small role' : 'Regular role';
    assertLatency(t, kind + ' admission P95', admission, 15);
    assertLatency(t, kind + ' finalize P95', finalize, 25);
  }
});

test('a role brief is the task, owner rules, the board, related records and role findings, read from evidence within its budget', t => {
  const { dispatchMemoryContext } = require('../electron/features/agents/dispatch-memory.cjs');
  const f = fixture(t), memory = f.connect(), now = Date.now();
  seedProtection(memory);
  memory.writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:brief' },
    { title: 'Keep rules', body: 'Never drop formal owner rules when context is tight.', scope: 'project' });
  const activeIds = [];
  for (let i = 0; i < 10; i++) {
    const { task_id } = memory.writer.planTask({ title: `T${i}`, description: 'Live work', seat: 'dev', allow: ['a.js'] });
    memory.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(now - 2000 + i, task_id);
    activeIds.push(task_id);
  }
  // A wait nobody is running and a task handed back eight days ago are newer on the board than any live task and still take no slot.
  const orphaned = memory.writer.planTask({ title: 'Orphaned waiting task', description: 'Nobody runs it', allow: ['src/protected.js'] }).task_id;
  const delivered = memory.writer.planTask({ title: 'Delivered old task', description: 'Long done', allow: ['src/protected.js'] }).task_id;
  memory.db.prepare("UPDATE tasks SET status='waiting', updated_at=? WHERE id=?").run(now + 1000, orphaned);
  memory.db.prepare("UPDATE tasks SET status='handed_back', updated_at=? WHERE id=?").run(now - 8 * 24 * 60 * 60 * 1000, delivered);
  const recent = memory.writer.planTask({ title: 'Delivered yesterday', description: 'Awaiting review', allow: ['src/protected.js'] }).task_id;
  memory.db.prepare("UPDATE tasks SET status='handed_back', updated_at=? WHERE id=?").run(now - 24 * 60 * 60 * 1000, recent);
  memory.writer.appendTimeline({ id: 'rf-1', kind: 'role_finding', speaker_kind: 'role', provenance: 'finish_role',
    body: 'The guard reads src/protected.js twice', occurred_at: now });

  const run = memory.writer.createRun({ title: 'Fix protected file', description: 'Work on src/protected.js', seat: 'backend', allow: ['src/protected.js'] });
  const options = { allow: ['src/protected.js'], seat: 'backend' }, brief = Buffer.from('Fix src/protected.js');
  const sectionsOf = card => [...card.matchAll(/^## (.+)$/gm)].map(match => match[1]);
  const knowledge = /Relevant project facts|Topic |Module hotspot|Issue cluster|catalog|路径已失效|memory_remember|memory_recall/;
  const normal = dispatchMemoryContext(memory, run.run_id, run.task_id, { ...options, small: false }, brief, () => {}, null);
  assert.ok(Buffer.byteLength(normal) <= 4096);
  assert.deepEqual(sectionsOf(normal), ['Your task', 'Owner rules', 'Project tasks', 'Related checks and fixes', 'Recent role findings']);
  const board = normal.split('## Project tasks\n')[1].split('\n\n')[0];
  assert.doesNotMatch(board, /Orphaned waiting task|Delivered old task/);
  assert.match(board, /Delivered yesterday/);
  for (const id of activeIds) assert.ok(board.includes(id), `active task ${id} keeps its board slot`);
  assert.match(normal, /- Fixed issue Old crash \| node --test guard/);
  assert.match(normal, /The guard reads src\/protected\.js twice/);
  assert.doesNotMatch(normal, knowledge);

  const small = dispatchMemoryContext(memory, run.run_id, run.task_id, { ...options, small: true }, brief, () => {}, null);
  assert.ok(Buffer.byteLength(small) <= 1536);
  assert.deepEqual(sectionsOf(small).slice(0, 2), ['Your task', 'Owner rules']);
  assert.doesNotMatch(small, knowledge);
  // A role card that leaves almost no room still gets the task and the owner's rules.
  const roleCard = 'R'.repeat(1536 - Buffer.byteLength(small) - 10);
  const tight = dispatchMemoryContext(memory, run.run_id, run.task_id, { ...options, small: true, roleCard }, brief, () => {}, null);
  assert.ok(Buffer.byteLength(tight) + Buffer.byteLength(roleCard) <= 1536);
  assert.match(tight, /## Your task\n/);
  assert.match(tight, /## Owner rules\n[\s\S]*Never drop formal owner rules/);
});

test('a brief reads its records in one snapshot and skips the settled-task scans while no task is old enough to settle', t => {
  const { dispatchMemoryContext } = require('../electron/features/agents/dispatch-memory.cjs');
  const f = fixture(t), memory = f.connect();
  const { task_id: delivered } = memory.writer.planTask({ title: 'Delivered yesterday', description: 'Awaiting review', allow: ['src/protected.js'] });
  memory.db.prepare("UPDATE tasks SET status='handed_back' WHERE id=?").run(delivered);
  const run = memory.writer.createRun({ title: 'Fix protected file', description: 'Work on src/protected.js', seat: 'backend', allow: ['src/protected.js'] });
  const exec = memory.db.exec.bind(memory.db), prepare = memory.db.prepare.bind(memory.db), statements = [], queries = [];
  t.mock.method(memory.db, 'exec', sql => { statements.push(sql); return exec(sql); });
  t.mock.method(memory.db, 'prepare', sql => { queries.push(sql); return prepare(sql); });
  const card = dispatchMemoryContext(memory, run.run_id, run.task_id, { allow: ['src/protected.js'], seat: 'backend' }, Buffer.from('Fix src/protected.js'), () => {}, null);
  assert.match(card, /Delivered yesterday/);
  assert.deepEqual(statements, ['BEGIN', 'COMMIT']);
  assert.equal(queries.some(sql => /fixed_by_task_id FROM bugs|json_each\(\?\)\) ORDER BY updated_at/.test(sql)), false);
});

test('the owner message of the turn not yet answered and the records of this task and run are no related records', t => {
  const { dispatchMemoryContext } = require('../electron/features/agents/dispatch-memory.cjs');
  const f = fixture(t), memory = f.connect(), now = Date.now();
  const tools = /memory_search|memory_get|file_history|my_task|task_board|check_result|propose_memory/;
  const run = memory.writer.createRun({ title: 'Rename the guard', description: 'Rename the guard', seat: 'backend', allow: ['lib/*.js'] });
  const owner = (id, turn, at) => memory.writer.appendTimeline({ id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
    provider_session_id: 'lead-session', turn_id: turn, body: 'Rename the guard in lib, please', occurred_at: at });
  const card = () => dispatchMemoryContext(memory, run.run_id, run.task_id, { allow: ['lib/*.js'] }, Buffer.from('Rename the guard'), () => {}, null);
  // The lead restates the owner's message of its running turn, so the search matches it; so it does the run's and the task's own records.
  owner('owner-now', 'turn-now', now);
  for (const own of [false, true]) {
    if (own) {
      memory.writer.appendTimeline({ id: 'own-run', kind: 'system_notice', speaker_kind: 'system', provenance: 'system_recovery',
        run_id: run.run_id, body: 'Rename the guard started', occurred_at: now });
      memory.writer.appendTimeline({ id: 'own-task', kind: 'decision', speaker_kind: 'orchestrator', provenance: 'ipc_send',
        task_id: run.task_id, body: 'Rename the guard first', occurred_at: now });
    }
    const fresh = card();
    assert.match(fresh, /^## Your task\n/);
    assert.doesNotMatch(fresh, /## Related checks and fixes|Rename the guard (?:in lib|started|first)/);
    assert.doesNotMatch(fresh, tools, 'the brief sends the role to no memory tool');
  }
  // An owner message of a turn the lead answered is an earlier round, and the brief still carries it.
  owner('owner-before', 'turn-before', now - 60000);
  memory.writer.appendTimeline({ id: 'reply-before', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'ipc_send',
    provider_session_id: 'lead-session', turn_id: 'turn-before', body: 'Done', occurred_at: now - 30000 });
  const earlier = card();
  assert.equal(earlier.match(/Rename the guard in lib/g)?.length, 1, 'the earlier round alone');
  assert.match(earlier, /## Related checks and fixes\n/);
});

test('a brief names memory tools only for records beside its own task and run, and check_result only for a check saved at this code state', t => {
  const f = fixture(t), memory = f.connect();
  const tools = /memory_search|memory_get|file_history|my_task|task_board|check_result|propose_memory/;
  const card = (options = {}, openMemory) => {
    const started = startMemoryRun({ id: randomUUID(), brief: Buffer.from('Fix the guard'), env: f.env, ...(openMemory && { openMemory }),
      options: { cwd: f.cwd, title: 'Fix the guard', role: 'exec', allow: ['src/protected.js'], ...options } });
    try { return started.memoryContext; } finally { started.memory?.close?.(); }
  };
  const archiveAll = () => memory.db.prepare('UPDATE tasks SET archived=1').run();
  // A new project holds only the task and run this dispatch has just made: no tool is named and the brief points to no lookup.
  const fresh = card();
  assert.match(fresh, /^## Your task\n/);
  assert.doesNotMatch(fresh, tools);
  const codex = briefOf({ agent: 'codex', cwd: f.cwd, allow: ['src/protected.js'] }, Buffer.from('Fix the guard'), null, { memoryContext: fresh }).toString();
  assert.doesNotMatch(codex, tools);
  // An earlier task makes the records worth a search, as all the brief carries; nothing links this task to the board.
  archiveAll();
  const earlier = card();
  assert.match(earlier, /\n\nThat is every record related to this task; use memory_search, memory_get or file_history only for more detail\. /);
  assert.match(earlier, /Use propose_memory only for a non-obvious fact others would otherwise hit again\.$/);
  assert.doesNotMatch(earlier, /my_task|task_board|check_result|Use my_task/);
  // A parent task brings back my_task and task_board.
  archiveAll();
  const parent = memory.writer.planTask({ title: 'Parent plan', description: 'Plan', allow: [] }).task_id;
  archiveAll();
  assert.match(card({ parentTaskId: parent }), /use memory_search, memory_get, file_history, my_task or task_board only for more detail\./);
  // check_result is named for a check saved at this code state, never for one whose state was inferred.
  archiveAll();
  const fingerprint = readCodeFingerprint(f.cwd);
  memory.writer.recordChecks([{ id: 'chk-inferred', command: 'node --test guard', status: 'pass', code_fingerprint: fingerprint, code_fingerprint_inferred: true }]);
  assert.doesNotMatch(card(), /check_result/);
  archiveAll();
  memory.writer.recordChecks([{ id: 'chk-observed', command: 'node --test guard', status: 'pass', code_fingerprint: fingerprint }]);
  assert.match(card(), /Before rerunning a check, look it up with check_result; skip the rerun only when check\.reusable is true\./);
  // A locked or damaged memory does not stop the dispatch; its brief then holds no memory and names no tool.
  memory.db.exec('BEGIN EXCLUSIVE');
  try { assert.equal(card(), ''); } finally { memory.db.exec('COMMIT'); }
  const damaged = path.join(f.root, 'damaged', 'memory.db');
  fs.mkdirSync(path.dirname(damaged));
  fs.writeFileSync(damaged, 'not a database '.repeat(512));
  const broken = card({}, (cwd, options) => openDispatchMemory(cwd, { ...options, dbPath: damaged }));
  assert.equal(broken, '');
  for (const agent of ['claude', 'codex', 'agy']) {
    assert.doesNotMatch(briefOf({ agent, cwd: f.cwd, allow: ['src/protected.js'] }, Buffer.from('Fix'), null, { memoryContext: broken }).toString(), tools);
  }
});

test('the dispatch code state is bounded and is not read for a queued run', t => {
  const f = fixture(t);
  const memoryDispatch = require('../electron/features/agents/dispatch-memory.cjs');
  assert.match(memoryDispatch.readCodeFingerprint(f.cwd), /^sha256-v1:/);
  assert.equal(memoryDispatch.readCodeFingerprint(f.cwd, undefined, { maxBytes: 1 }), null);
  const memory = { writer: { createRun: () => ({ available: false, spooled: true }) }, deferWrites: () => null, close() {} };
  let reads = 0;
  const started = memoryDispatch.startMemoryRun({ options: { agent: 'codex', cwd: f.cwd, allow: [] }, brief: Buffer.from('Fix'), head: null,
    env: f.env, id: 'queued-run', openMemory: () => memory, fingerprint: () => { reads++; return 'state'; } });
  assert.deepEqual([reads, started.codeState, started.memoryRun], [0, null, true]);
});
