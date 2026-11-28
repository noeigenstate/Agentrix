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
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { diffStatsBetween, snapshot } = require('../electron/boundaries.cjs');
const { run, openDispatchMemory, readCodeFingerprint, startMemoryRun } = require('../integration/dispatch.cjs');
const { readRoleBinding } = require('../integration/role-artifacts.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');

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
    git('init', '-q', '--template=');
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

function assignment(f, extras, allow, readOnly) {
  return ['claude', '--role', 'exec', '--title', 'Implement', '--model', 'sonnet', '--effort', 'high', '--permission', readOnly ? 'dontAsk' : 'acceptEdits',
    '--seat', 'developer', ...allow.flatMap(file => ['--allow', file]), '--cwd', f.cwd, '--brief', f.brief, '--out', f.out, ...extras];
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

async function dispatchFixture(f, extras, work, { allow = ['src/protected.js'], readOnly = false, ...overrides } = {}) {
  const events = [], timing = [];
  const session = randomUUID();
  let workerError, modelPrompt;
  const exitCode = await run(assignment(f, extras, allow, readOnly), {
    env: f.env, onEvent: event => events.push(event), onMemoryTiming: item => timing.push(item), ...overrides,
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
        try {
          child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-5-5' }) + '\n');
          await work?.(server);
        } catch (error) { workerError = error; }
        modelPrompt = Buffer.concat(chunks).toString('utf8');
        child.stdout.end(JSON.stringify({ type: 'result', session_id: session, result: 'Legacy answer' }) + '\n');
        child.stderr.end(); child.exitCode = workerError ? 1 : 0;
        child.emit('exit', child.exitCode, null); child.emit('close', child.exitCode, null);
      });
      return child;
    },
  });
  if (workerError) throw workerError;
  return { exitCode, events, timing, modelPrompt, session };
}

const checkCommand = 'node --test tests/a.test.js';
const checkNote = 'AssertionError: expected 2 but got 3';
const checkLookup = command => ({ name: 'check_result', args: { command } });
function dispatchRunId(delivery) {
  assert.equal(delivery.exitCode, 0, JSON.stringify(delivery.events));
  return delivery.events.find(event => event.type === 'dispatch.started').id;
}

async function reportCheck(server, { command = checkCommand, lookup = false, result = 'fail' } = {}) {
  const replies = await roleMcp(server, [
    ...(lookup ? [checkLookup(command)] : []),
    { name: 'finish_role', args: { answer: 'Checked the change.', verification: { ran: [{ command, result, note: checkNote }], unverified: [] } } },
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

test('dispatch attaches task, dependency, previous failure and protection evidence, and records handback beside the legacy journal', async t => {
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
        answer: 'Rolled into the report.', findings: ['Watch the protected calls'],
        verification: { ran: [{ command: 'node --test guard', result: 'fail', note: 'Guard reproduces the crash' },
          { command: 'node --test previous-state', result: 'pass', note: 'Ran before the edit' }], unverified: ['Native GUI'] },
      } },
    ]);
    assert.deepEqual(JSON.parse(check.result.content[0].text), { found: false, code_fingerprint: expectedFingerprint, check: null });
    assert.deepEqual(JSON.parse(reply.result.content[0].text), { saved: true, calls: 1 });
  });
  assert.equal(delivery.exitCode, 0);
  assert.match(delivery.modelPrompt, /Depends on .*handed_back/);
  assert.match(delivery.modelPrompt, /Do not rerun a check that already has a result for the same code state/);
  assert.match(delivery.modelPrompt, /Failed check node --test old \| Former crash detail/);
  assert.match(delivery.modelPrompt, /Fixed issue Old crash \| node --test guard/);
  const saved = memory.reader.getEntry({ entity_type: 'run', entity_id: binding.runId }).data;
  assert.equal(saved.answer_text, 'Rolled into the report.');
  assert.equal(saved.observed_model, 'claude-sonnet-5-5');
  assert.equal(saved.provider_session_id, delivery.session);
  assert.equal(saved.base_commit, f.git('rev-parse', 'HEAD'));
  assert.equal(saved.brief_text, fs.readFileSync(f.brief, 'utf8'));
  const entry = memory.reader.fileHistory({ path: 'src/protected.js' }).entries.find(row => row.run_id === binding.runId);
  assert.equal(entry.attribution_confidence, 'unknown');
  assert.deepEqual(entry.files.map(({ op, lines_added, lines_deleted }) => [op, lines_added, lines_deleted]), [['M', 2, 1]]);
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
  assert.equal(projectTeam(f.cwd).entries().find(row => row.id === binding.runId && row.type === 'end').reason, 'exit');
});

test('an unreadable database replays the handback, regression and task status together', async t => {
  const f = fixture(t), memory = f.connect();
  const { bugId } = seedProtection(memory);
  const writer = memory.deferWrites();
  const answer = 'Saved the failed protection check.';
  const output = await dispatchFixture(f, [], async server => {
    const [reply] = await roleMcp(server, [{ name: 'finish_role', args: { answer, verification: { ran: [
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
        { name: 'finish_role', args: { answer: 'Complete',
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
  const mainMemory = createMainMemory({ userData: path.join(f.root, 'profile') });
  try {
    const write = await mainMemory.openProjectMemory(project, 'write', { entries: [
      { id: 'earlier-request', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Keep the earlier request.' },
    ] });
    assert.equal(write.available, true);
    f.initializeGit();
    let binding;
    const output = await dispatchFixture(f, [], async server => {
      const [, , runId, folder] = server.args;
      binding = await readRoleBinding(folder, runId);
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

test('SSH role MCP reports unavailable memory and still saves the old result', async t => {
  const f = fixture(t);
  f.env.AGENTRIX_REMOTE_ROLE_TOOLS = '1';
  const delivery = await dispatchFixture(f, [], async server => {
    const [missing, finish] = await roleMcp(server, [
      { name: 'my_task', args: {} },
      { name: 'finish_role', args: { answer: 'SSH role result' } },
    ]);
    assert.deepEqual(JSON.parse(missing.result.content[0].text), { available: false, reason: 'ssh_memory_on_desktop' });
    assert.deepEqual(JSON.parse(finish.result.content[0].text), { saved: true, calls: 1 });
  }, { openMemory: () => assert.fail('An SSH dispatch opened SQLite') });
  assert.equal(delivery.exitCode, 0);
  assert.equal(fs.readFileSync(f.out, 'utf8'), 'SSH role result');
  assert.equal(fs.existsSync(path.join(projectTeam(f.cwd).directory, 'memory.db')), false);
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
      const create = connection.writer.createRun, read = connection.reader.buildBriefContext;
      connection.writer.createRun = input => {
        const start = performance.now(), result = create(input);
        writes.push(performance.now() - start);
        return result;
      };
      connection.reader.buildBriefContext = input => {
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
