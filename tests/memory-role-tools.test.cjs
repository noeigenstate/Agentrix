const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { test } = require('node:test');
const { promisify } = require('node:util');
require('./fixtures/team-isolation.cjs');
const { createRoleMemoryTools, createRoleTools, serve } = require('../integration/role-tools.cjs');
const { createRoleArtifacts, readRoleBinding, roleResultServer, writeRoleBinding } = require('../integration/role-artifacts.cjs');
const { openDispatchMemory, readCodeFingerprint, run, startMemoryRun } = require('../integration/dispatch.cjs');
const { assertLatency } = require('./helpers/latency-budget.cjs');
const { ROLE_MCP_TOOLS, workerToolArgs } = require('../electron/features/cli-adapters/workers.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { createRequests } = require('../electron/features/agy-acp/requests.cjs');
const { ROLE_SERVER } = require('../electron/features/agy-acp/session.cjs');
const { started } = require('./helpers/dispatch-events.cjs');
const { answeringBroker } = require('./fixtures/claude-broker.cjs');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-memory-tools-')));
  const close = [];
  t.after(async () => {
    for (const dispose of close) dispose();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const cwd = path.join(root, 'repo'), bootstrap = path.join(root, 'lead.json');
  fs.mkdirSync(cwd);
  fs.writeFileSync(bootstrap, '{}');
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n');
  fs.writeFileSync(bootstrap + '.seats', JSON.stringify({ developer: { model: 'sonnet', effort: 'high' } }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '--template=');
  fs.writeFileSync(path.join(cwd, 'a.js'), 'first line\n');
  git('add', '--', 'a.js');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base');
  return { root, cwd, git, close, env: { AGENTRIX_BOOTSTRAP: bootstrap } };
}

function setupRole(memory, seat = 'developer') {
  const { task_id: taskId } = memory.writer.planTask({ title: 'Implement feature', description: 'Public assignment', seat, allow: ['a.js'] });
  const runId = randomUUID();
  memory.writer.createRun({ run_id: runId, task_id: taskId, seat, agent: 'claude' });
  memory.writer.confirmRun(runId, { observed_model: 'claude-sonnet-5-5', provider_session_id: randomUUID() });
  return { runId, taskId, seat, dbPath: memory.dbPath };
}

async function rpc(roles, name, args) {
  let reply;
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const output = new Writable({ write(chunk, _encoding, done) { reply = JSON.parse(chunk); done(); } });
  await serve({ roles, input: Readable.from([JSON.stringify(request) + '\n']), output });
  return reply.result?.content[0].text;
}

test('memory MCP with same-signature stand-ins binds role writes and never opens SSH SQLite', async () => {
  const binding = { runId: randomUUID(), taskId: randomUUID(), seat: 'developer', cwd: process.cwd(), dbPath: path.resolve('fake.db') };
  const seen = [];
  const openMemory = (_cwd, options) => ({
    available: true,
    reader: { getMyTask: bound => ({ task_id: bound.taskId }), findCheckResult: args => ({ ...args, status: 'pass' }) },
    writer: { updateMyTask: (...args) => { seen.push(args); return { task_id: args[0].taskId, status: args[1].status }; } },
    close() { assert.equal(options.dbPath, binding.dbPath); },
  });
  const worker = createRoleMemoryTools({ binding, openMemory, fingerprint: () => 'observed' });
  assert.deepEqual(worker.list().map(tool => tool.name).sort(),
    ['check_result', 'file_history', 'memory_get', 'memory_search', 'my_task', 'propose_memory', 'task_board', 'update_my_task']);
  assert.equal((await worker.tools.my_task({})).task_id, binding.taskId);
  assert.equal((await worker.tools.check_result({ command: 'node --test a' })).check.code_fingerprint, 'observed');
  await assert.rejects(worker.tools.update_my_task({ task_id: randomUUID(), status: 'running', note: 'spoof' }), /Invalid/);
  await assert.rejects(worker.tools.update_my_task({ status: 'accepted', note: 'spoof' }), /Invalid/);
  assert.equal(worker.tools.plan_task, undefined);
  assert.equal(worker.tools.sync_ci, undefined);
  await worker.tools.update_my_task({ status: 'blocked', note: 'Waiting' });
  assert.deepEqual(seen, [[binding, { status: 'blocked', note: 'Waiting' }]]);
  const sshEnv = { AGENTRIX_REMOTE_ROLE_TOOLS: '1' };
  const ssh = createRoleMemoryTools({ env: sshEnv, openMemory: () => assert.fail('SSH opened a database') });
  for (const name of ['my_task', 'task_board', 'check_result']) {
    assert.deepEqual(await ssh.tools[name](name === 'check_result' ? { command: 'test' } : {}), { available: false, reason: 'ssh_memory_on_desktop' });
  }
});

test('release regression: start_role forwards optional dependencies and includes the task title in its receipt', async t => {
  const { cwd, root, env } = fixture(t);
  fs.writeFileSync(env.AGENTRIX_BOOTSTRAP + '.seats', JSON.stringify({ developer: { model: 'sonnet', effort: 'high' }, reviewer: { model: 'sonnet', effort: 'high' } }));
  const id = randomUUID(), task = randomUUID(), parent = randomUUID(), needed = randomUUID(), calls = [];
  const { tools } = createRoleTools({ cwd, env, tempRoot: root, engine: async (args, { onEvent }) => {
    calls.push(args);
    onEvent(started(id, 'claude', { model: 'claude-sonnet-5-5', effort: 'high', fast: false }));
    return 0;
  } });
  const role = { seat: 'developer', title: 'Dispatch', brief: 'Keep the full brief', allow: ['a.js'] };
  await assert.rejects(tools.start_role({ ...role, task_id: task, parent_task_id: parent }), /only used when creating/);
  const receipt = await tools.start_role({ ...role, task_id: task, depends_on: [needed, needed] });
  assert.deepEqual(Object.keys(receipt).sort(), ['id', 'routing', 'seat', 'started', 'title']);
  assert.equal(receipt.id, id);
  assert.equal(receipt.title, role.title);
  assert.equal(calls[0][calls[0].indexOf('--task-id') + 1], task);
  assert.equal(calls[0][calls[0].indexOf('--depends-on') + 1], needed);
  // The developer run above is still open, so the child task writes other files.
  await tools.start_role({ ...role, seat: 'reviewer', allow: ['b.js'], parent_task_id: parent });
  assert.equal(calls.at(-1)[calls.at(-1).indexOf('--parent-task-id') + 1], parent);
});

test('start_role with task_id records a rework run under the same task and parent_task_id links a child task', async t => {
  const { cwd, root, env, close } = fixture(t);
  const control = createDispatchControl({ resolveRun: auth => auth.sessionKey === 'synthetic-session'
    ? { runId: auth.runId, projectId: 'p', agent: 'claude', cwd, allow: ['a.js'], readOnly: false } : null });
  const { address } = await control.listen();
  t.after(() => control.close());
  control.onRequest('claude-sdk.run', answeringBroker('Done'));
  fs.writeFileSync(env.AGENTRIX_BOOTSTRAP, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  const engine = (args, options) => run(args.filter(arg => arg !== '--detach'), {
    ...options,
    env: { ...env, AGENTRIX_SEATS: fs.readFileSync(env.AGENTRIX_BOOTSTRAP + '.seats', 'utf8') },
    launch: () => assert.fail('a Claude role must not launch a CLI'),
  });
  const roles = createRoleTools({ cwd, env, tempRoot: root, engine });
  const { task_id: taskId } = await roles.tools.plan_task({ title: 'Repair parser', description: 'Fix bug', seat: 'developer', allow: ['a.js'] });
  const first = await roles.tools.start_role({ seat: 'developer', title: 'Repair parser', brief: 'First attempt', allow: ['a.js'], task_id: taskId });
  const second = await roles.tools.start_role({ seat: 'developer', title: 'Repair parser', brief: 'Second attempt after feedback', allow: ['a.js'], task_id: taskId });
  assert.notEqual(first.id, second.id);

  const memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const runs = memory.db.prepare('SELECT id, task_id FROM runs WHERE task_id=? ORDER BY rowid').all(taskId);
  assert.deepEqual(runs.map(row => row.id), [first.id, second.id]);
  assert.equal(memory.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 1);
  const startEvents = memory.db.prepare("SELECT run_id FROM task_events WHERE task_id=? AND evidence_kind='start_role' ORDER BY seq").all(taskId);
  assert.deepEqual(startEvents.map(row => row.run_id), [first.id, second.id]);

  const child = await roles.tools.start_role({ seat: 'developer', title: 'Follow-up task', brief: 'Handle follow-up', allow: ['a.js'], parent_task_id: taskId });
  const childRun = memory.db.prepare('SELECT task_id FROM runs WHERE id=?').get(child.id);
  const childTask = memory.db.prepare('SELECT id, parent_task_id FROM tasks WHERE id=?').get(childRun.task_id);
  assert.notEqual(childTask.id, taskId);
  assert.equal(childTask.parent_task_id, taskId);
});

test('start_role tells the conductor why memory refused admission', async t => {
  const { cwd, env, root } = fixture(t), missing = randomUUID();
  const roles = createRoleTools({ cwd, env, tempRoot: root, engine: (args, options) => run(args.filter(arg => arg !== '--detach'), {
    ...options, resolveExecutable: () => assert.fail('A refused role tried to resolve a CLI'), launch: () => assert.fail('A refused role was launched'),
  }) });
  const input = { seat: 'developer', title: 'Deliver', brief: 'Existing assignment', readOnly: true, task_id: missing };
  const message = 'The task, parent task, or a dependency could not be found.';
  await assert.rejects(roles.tools.start_role(input), { code: 'memory.unknown_record', message });
  assert.equal(await rpc(roles, 'start_role', input), message);
});

test('release regression: eligible lead and role memory writes spool and replay while SQLite is unavailable', async t => {
  const { cwd, env, git, close } = fixture(t), memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const binding = { ...setupRole(memory), cwd }, sha = git('rev-parse', 'HEAD');
  const worker = createRoleMemoryTools({ binding, env });
  const realExec = promisify(require('node:child_process').execFile);
  const lead = createRoleTools({ cwd, env, gitExec: (file, args, options) => file === 'git' ? realExec(file, args, options)
    : Promise.resolve({ stdout: JSON.stringify([{ databaseId: 5, headSha: sha, workflowName: 'unit', status: 'completed', conclusion: 'success' }]) }) });
  const actor = { kind: 'orchestrator' };
  const { bug_id } = memory.writer.reportBug(actor, { title: 'Found issue', description: 'Change this record' });
  const { task_id, run_id } = memory.writer.createRun({ title: 'Finished task', description: 'Update in the queue' });
  const evidence = 'failed-check:' + randomUUID();
  memory.writer.finalizeRun({ run_id, reason: 'exit', checks: [{ id: evidence, command: 'node --test failed', status: 'fail' }] });
  const recovery = memory.dbPath + '.recovering';
  fs.writeFileSync(recovery, 'fixture recovery');
  try {
    const queued = [
      [lead.tools.plan_task, { title: 'Queued plan', description: 'Save later' }],
      [worker.tools.update_my_task, { status: 'waiting', note: 'Queued role progress' }],
      [lead.tools.update_task, { task_id, status: 'changes_requested', evidence_kind: 'check_fail', evidence_ref: evidence }],
      [lead.tools.report_bug, { title: 'Queued defect', description: 'Save later' }],
      [lead.tools.update_bug, { bug_id, note: 'Queued defect note' }],
      [lead.tools.record_commit, { sha }],
      [lead.tools.sync_ci, { commit_sha: sha }],
    ];
    for (const [tool, args] of queued) {
      const result = await tool(args);
      assert.equal(result.available, false);
      assert.equal(result.spooled, true, JSON.stringify(args));
    }
    const refused = await lead.tools.record_commit({ sha, run_ids: [binding.runId] });
    assert.equal(refused.reason, 'memory_db_corrupt');
    assert.equal(refused.spooled, undefined);
    assert.equal((await lead.tools.task_board({})).reason, 'memory_db_corrupt');
  } finally { fs.unlinkSync(recovery); }
  const replay = openDispatchMemory(cwd, { env });
  close.push(replay.close);
  assert.deepEqual(replay.db.spoolResult, { applied: 7, failed: 0 });
  assert.equal(replay.reader.getMyTask(binding).status, 'waiting');
  assert.equal(replay.db.prepare('SELECT count(*) AS count FROM checks WHERE ci_run_id=?').get('5').count, 1);
});

test('release regression: my_task reports a bound queued admission and replays it once the lock clears', async t => {
  const { cwd, env, close } = fixture(t), memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const id = randomUUID();
  let worker, binding;
  memory.db.exec('BEGIN IMMEDIATE');
  try {
    const admitted = startMemoryRun({ id, env, brief: Buffer.from('Queued assignment'),
      options: { cwd, title: 'Queued task', role: 'exec', agent: 'claude', seat: 'developer', allow: ['a.js'] } });
    close.push(admitted.memory.close);
    admitted.writeMemory('confirmRun', id, { observed_model: 'fixture-model' });
    binding = { runId: id, taskId: admitted.taskId, seat: 'developer', cwd, dbPath: memory.dbPath };
    worker = createRoleMemoryTools({ binding, env });
    const start = performance.now(), waiting = await worker.tools.my_task({});
    const elapsedMs = performance.now() - start;
    assertLatency(t, 'my_task with a held SQLite write lock', elapsedMs, 250);
    assert.deepEqual(waiting, { available: false, reason: 'memory_write_spooled', spooled: true });
    const progress = await worker.tools.update_my_task({ status: 'waiting', note: 'Keep this update behind admission' });
    assert.equal(progress.spooled, true);
  } finally { memory.db.exec('ROLLBACK'); }
  const result = await worker.tools.my_task({});
  assert.equal(result.task_id, binding.taskId);
  assert.equal(result.status, 'waiting');
  assert.equal(result.run.model, 'fixture-model');
});

test('real role tools bind writes to a live seat and reuse only an exact command in the same code state', async t => {
  const { root, cwd, env, close } = fixture(t);
  const memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const binding = { ...setupRole(memory), cwd };
  const other = { ...setupRole(memory, 'reviewer'), cwd };
  const { folder } = await createRoleArtifacts(root);
  await writeRoleBinding(folder, binding);
  assert.deepEqual(await readRoleBinding(folder, binding.runId), binding);
  await assert.rejects(readRoleBinding(folder, other.runId), /Invalid role memory binding/);
  const { tools } = createRoleMemoryTools({ binding });
  assert.equal((await tools.my_task({})).task_id, binding.taskId);
  assert.deepEqual(await tools.update_my_task({ status: 'waiting', note: 'Evidence pending' }), { task_id: binding.taskId, status: 'waiting' });
  const forged = createRoleMemoryTools({ binding: { ...binding, taskId: other.taskId } });
  await assert.rejects(forged.tools.update_my_task({ status: 'blocked', note: 'spoof' }), /own current running task/);
  const code_fingerprint = readCodeFingerprint(cwd);
  assert.ok(code_fingerprint);
  memory.writer.finalizeRun({ run_id: binding.runId, reason: 'exit', answer: 'done', checks: [{ command: 'test a', status: 'pass', code_fingerprint }] });
  await assert.rejects(tools.update_my_task({ status: 'running', note: 'late' }), /own current running task/);
  const worker = createRoleMemoryTools({ binding: other });
  const lead = createRoleTools({ cwd, env });
  assert.equal((await worker.tools.check_result({ command: 'test a' })).check.run_id, binding.runId);
  assert.equal((await lead.tools.check_result({ command: 'test a' })).check.status, 'pass');
  assert.equal((await worker.tools.check_result({ command: 'test b' })).found, false);
  fs.writeFileSync(path.join(cwd, 'a.js'), 'edited after check\n');
  assert.equal((await worker.tools.check_result({ command: 'test a' })).found, false);
  assert.equal(memory.reader.getMyTask(other).status, 'running');
  await assert.rejects(lead.tools.update_task({ task_id: other.taskId, status: 'accepted', evidence_kind: 'check_pass', evidence_ref: binding.runId }),
    { code: 'memory.task_status_forbidden' });
});

test('file history keeps the next offset in sync with the entries sent within the MCP byte limit', async t => {
  const { cwd, env, close } = fixture(t);
  const memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const { task_id } = memory.writer.planTask({ title: '"'.repeat(240), description: 'Record file revisions' });
  const ids = Array.from({ length: 30 }, (_, i) => 'change-' + i);
  for (const id of ids) memory.writer.recordChange({ id, task_id, recorded_at: 1000, files: [{ file_path: 'a.js', op: 'M' }] });
  const roles = createRoleTools({ cwd, env });
  const args = { path: 'a.js', limit: 50 };
  const queryPage = memory.reader.fileHistory(args);
  const seen = [];
  let offset = 0;
  for (;;) {
    const content = await rpc(roles, 'file_history', offset ? { ...args, offset } : args);
    assert.ok(Buffer.byteLength(JSON.stringify(content)) <= 12 * 1024);
    const page = JSON.parse(content);
    if (offset === 0) assert.ok(page.entries.length < queryPage.entries.length, 'the MCP limit shortens the query page');
    seen.push(...page.entries.map(entry => entry.change_id));
    if (!page.has_more) {
      assert.equal(page.next_offset, null);
      break;
    }
    assert.ok(page.entries.length > 0);
    assert.equal(page.next_offset, seen.length);
    offset = page.next_offset;
  }
  assert.deepEqual(seen, ids.toReversed());
  assert.deepEqual(await roles.tools.file_history({ ...args, offset: ids.length }), { entries: [], has_more: false, next_offset: null });
  for (const invalid of [-1, 0.5]) await assert.rejects(roles.tools.file_history({ ...args, offset: invalid }), /Invalid file_history arguments/);
});

test('check result preserves reuse and failure status in both full and shortened replies', async t => {
  const { cwd, env, close } = fixture(t);
  const memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const code_fingerprint = readCodeFingerprint(cwd);
  assert.ok(code_fingerprint);
  const binding = { ...setupRole(memory), cwd };
  const roles = createRoleMemoryTools({ binding, env });
  for (const [inferred, shortened] of [[0, false], [0, true], [1, false], [1, true]]) {
    const command = `test ${inferred} ${shortened}`;
    const summary = shortened ? '\\'.repeat(4096) : 'Failure detail';
    memory.writer.recordChecks([{ command, status: 'fail', summary, code_fingerprint, code_fingerprint_inferred: inferred }]);
    const result = JSON.parse(await rpc(roles, 'check_result', { command }));
    assert.equal(result.found, true);
    assert.equal(result.check.status, 'fail');
    assert.equal(result.has_more, shortened ? true : undefined);
    assert.equal(result.check.reusable, inferred === 0);
  }
});

test('lead tools verify commits and CI through Git evidence, and page complete records within the MCP limits', async t => {
  const { cwd, env, git } = fixture(t), calls = [];
  const realExec = require('node:util').promisify(require('node:child_process').execFile);
  const sha = git('rev-parse', 'HEAD');
  const roles = createRoleTools({ cwd, env, gitExec: (file, args, options) => {
    if (file === 'git') return realExec(file, args, options);
    calls.push(args);
    const run = { databaseId: 5, headSha: sha, workflowName: 'tests', status: 'completed', conclusion: 'failure',
      updatedAt: '2026-01-01T00:00:00Z' };
    const result = args[1] === 'list' ? [run] : { headSha: sha, jobs: [{ name: 'unit', status: 'completed', conclusion: 'failure' }] };
    return Promise.resolve({ stdout: JSON.stringify(result) });
  } });
  const description = ('多字 \\"line\\"\n').repeat(10_000);
  const { task_id } = await roles.tools.plan_task({ title: 'Build', description, allow: ['a.js'] });
  const change = await roles.tools.record_commit({ sha, task_ids: [task_id] });
  assert.ok(change.change_id);
  await assert.rejects(roles.tools.record_commit({ sha: 'HEAD' }), /commit SHA/);
  assert.deepEqual(await roles.tools.sync_ci({ commit_sha: sha }), { available: true, checksAdded: 1, running: 0 });
  assert.equal(calls.length, 2);
  assert.equal((await roles.tools.task_board({})).tasks[0].status, 'changes_requested');
  const pathHistory = await roles.tools.file_history({ path: 'a.js' });
  assert.equal(pathHistory.entries[0].commit_sha, sha);
  assert.equal(pathHistory.entries[0].files[0].lines_added, 1);
  let byte_offset = 0, text = '';
  do {
    const content = await rpc(roles, 'memory_get', { entity_type: 'task', entity_id: task_id, byte_offset });
    assert.ok(Buffer.byteLength(JSON.stringify(content)) <= 64 * 1024);
    const entry = JSON.parse(content);
    text += entry.data;
    byte_offset = entry.next_byte_offset;
  } while (byte_offset);
  assert.equal(JSON.parse(text).description, description);
  const board = await rpc(roles, 'task_board', {});
  assert.ok(Buffer.byteLength(JSON.stringify(board)) <= 12 * 1024);
});

test('lead CI sync restores a task using the latest result of each workflow in an unordered response', async t => {
  const { cwd, env, git } = fixture(t), sha = git('rev-parse', 'HEAD');
  const runRow = (databaseId, workflowName, conclusion, minute) => ({ databaseId, headSha: sha, workflowName, status: 'completed',
    conclusion, updatedAt: `2026-01-01T00:0${minute}:00Z` });
  const failed = runRow(5, 'tests', 'failure', 1);
  const passes = [runRow(6, 'lint', 'success', 1), runRow(7, 'tests', 'success', 2)];
  let runs = [failed];
  const realExec = promisify(require('node:child_process').execFile);
  const roles = createRoleTools({ cwd, env, gitExec: (file, args, options) => {
    if (file === 'git') return realExec(file, args, options);
    return { stdout: JSON.stringify(args[1] === 'list' ? runs : { headSha: sha, jobs: [] }) };
  } });
  const { task_id } = await roles.tools.plan_task({ title: 'Build', description: 'Wait for both workflows' });
  await roles.tools.record_commit({ sha, task_ids: [task_id] });
  const sync = () => roles.tools.sync_ci({ commit_sha: sha });
  const current = async () => (await roles.tools.task_board({})).tasks.find(task => task.id === task_id);
  await sync();
  assert.equal((await current()).realized_state, 'regressed');
  runs = [failed, ...passes];
  assert.deepEqual(await sync(), { available: true, checksAdded: 2, running: 0 });
  assert.equal((await current()).realized_state, 'verified_ci');
  runs = [failed];
  assert.equal((await sync()).checksAdded, 0);
  assert.equal((await current()).status, 'verified');
});

test('update_task accepts an explicit regression backed by a failed check', async t => {
  const { cwd, env, close } = fixture(t), memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const { taskId, runId } = setupRole(memory), check = randomUUID();
  memory.writer.finalizeRun({ run_id: runId, reason: 'exit', checks: [{ id: check, command: 'test regression', status: 'fail' }] });
  const roles = createRoleTools({ cwd, env });
  const result = await roles.tools.update_task({ task_id: taskId, status: 'changes_requested', realized_state: 'regressed',
    evidence_kind: 'check_fail', evidence_ref: check });
  assert.deepEqual(result, { saved: true });
  assert.equal(memory.db.prepare('SELECT realized_state FROM tasks WHERE id=?').get(taskId).realized_state, 'regressed');
});

test('report_bug records the observed conductor model when supplied', async t => {
  const { cwd, env, close } = fixture(t), memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const roles = createRoleTools({ cwd, env });
  const input = { title: 'Defect', description: 'Reported by the conductor' };
  const observed = JSON.parse(await rpc(roles, 'report_bug', { ...input, found_by_model: 'observed-lead-model' }));
  const unreported = await roles.tools.report_bug(input);
  const row = memory.db.prepare('SELECT found_by_seat,found_by_model FROM bugs WHERE id=?');
  assert.deepEqual({ ...row.get(observed.bug_id) }, { found_by_seat: 'orchestrator', found_by_model: 'observed-lead-model' });
  assert.deepEqual({ ...row.get(unreported.bug_id) }, { found_by_seat: 'orchestrator', found_by_model: 'unreported' });
});

test('memory gap 7: an unlinked owner message must follow the latest handback to accept a task', async t => {
  const { cwd, env, close } = fixture(t);
  const roles = createRoleTools({ cwd, env });
  const { task_id } = await roles.tools.plan_task({ title: 'Deliver', description: 'Get the owner’s approval' });
  const other = await roles.tools.plan_task({ title: 'Other delivery', description: 'Has separate approval' });
  const memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const accept = { task_id, status: 'accepted', evidence_kind: 'owner_action' };
  const approval = { kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: '通过' };
  const acceptUsing = evidence_ref => roles.tools.update_task({ ...accept, evidence_ref });
  const handBack = (started_at, ended_at, taskId = task_id) => {
    const { run_id } = memory.writer.createRun({ task_id: taskId, started_at });
    memory.writer.finalizeRun({ run_id, ended_at, reason: 'exit' });
  };
  const invalid = [
    { ...approval, kind: 'system_notice', speaker_kind: 'system', provenance: 'native_event' },
    { ...approval, speaker_kind: 'orchestrator' },
    { ...approval, provenance: 'legacy_import' },
    { ...approval, task_id: other.task_id },
    { ...approval, kind: 'owner_acceptance', provenance: 'grade_ipc', metadata: { outcome: 'sent-back' } },
  ];
  for (const row of invalid) {
    const { id } = memory.writer.appendTimeline(row);
    await assert.rejects(acceptUsing(id), { code: 'memory.owner_acceptance_required' });
  }
  await assert.rejects(acceptUsing('missing'), { code: 'memory.owner_acceptance_required' });
  const stale = memory.writer.appendTimeline({ ...approval, occurred_at: 10, body: 'Please finish the other delivery first.' });
  handBack(20, 30);
  await assert.rejects(acceptUsing(stale.id), { code: 'memory.owner_acceptance_required' });
  const firstApproval = memory.writer.appendTimeline({ ...approval, occurred_at: 40 });
  await acceptUsing(firstApproval.id);
  handBack(50, 60);
  await assert.rejects(acceptUsing(firstApproval.id), { code: 'memory.owner_acceptance_required' });
  const simultaneous = memory.writer.appendTimeline({ ...approval, occurred_at: 60 });
  await assert.rejects(acceptUsing(simultaneous.id), { code: 'memory.owner_acceptance_required' });
  assert.equal(memory.db.prepare('SELECT status FROM tasks WHERE id=?').get(task_id).status, 'handed_back');

  const { id } = memory.writer.appendTimeline({ ...approval, occurred_at: 70 });
  assert.deepEqual(JSON.parse(await rpc(roles, 'update_task', { ...accept, evidence_ref: id })), { saved: true });
  const saved = memory.db.prepare('SELECT status,realized_state FROM tasks WHERE id=?').get(task_id);
  assert.deepEqual({ ...saved }, { status: 'accepted', realized_state: 'accepted' });
  const event = memory.db.prepare("SELECT actor_kind,evidence_kind,evidence_ref FROM task_events WHERE task_id=? AND to_status='accepted' ORDER BY seq DESC").get(task_id);
  assert.deepEqual({ ...event }, { actor_kind: 'orchestrator', evidence_kind: 'owner_action', evidence_ref: id });
  const acceptOther = evidence_ref => roles.tools.update_task({ ...accept, task_id: other.task_id, evidence_ref });
  const early = memory.writer.appendTimeline({ ...approval, task_id: other.task_id, occurred_at: 5 });
  await assert.rejects(acceptOther(early.id), { code: 'memory.owner_acceptance_required' });
  handBack(6, 7, other.task_id);
  const linked = memory.writer.appendTimeline({ ...approval, task_id: other.task_id, occurred_at: 8 });
  await acceptOther(linked.id);
  assert.equal(memory.db.prepare('SELECT status FROM tasks WHERE id=?').get(other.task_id).status, 'accepted');
});

test('the common worker allowlist grants only the role MCP tools in Claude and agy', () => {
  const roleServer = roleResultServer('dispatch.cjs', randomUUID(), process.cwd());
  const args = workerToolArgs(true, 'win32', 'role-config.json', roleServer.toolNames);
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
  const decide = createPolicy({ owner: 'dispatch', roleServer, readOnly: true, cwd: process.cwd(), allow: [] });
  const replies = [];
  const requests = createRequests({
    spec: { owner: 'dispatch', mcpServers: [{ name: ROLE_SERVER }], cwd: process.cwd(), readOnly: true, allow: [] },
    rpc: { respond: (_id, payload) => replies.push(payload.outcome), closed: false },
    events: { publish() {} }, providerSessionId: () => 'fixture-session', active: () => true, setState() {},
  });
  for (const name of ROLE_MCP_TOOLS) {
    const claudeName = 'mcp__agentrix_role__' + name;
    assert.ok(allowed.includes(claudeName));
    assert.equal(decide(claudeName, {}).behavior, 'allow');
    requests.open({ id: name, method: 'session/request_permission', params: {
      sessionId: 'fixture-session', toolCall: { name: 'mcp_agentrix_role_' + name }, options: [{ optionId: 'allow' }],
    } });
  }
  assert.equal(decide('mcp__agentrix_role__update_task', {}).behavior, 'deny');
  assert.ok(replies.every(outcome => outcome.optionId === 'allow'));
  assert.equal(replies.length, ROLE_MCP_TOOLS.length);
});

test('the retired remember and recall tools and kinds are refused for roles and the lead, and a long search reply stays within 12 KiB', async t => {
  const { cwd, env, close } = fixture(t);
  const memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  const binding = { ...setupRole(memory), cwd };
  const lead = createRoleTools({ cwd, env }), worker = createRoleMemoryTools({ binding, env });
  const { task_id } = memory.writer.planTask({ title: 'Alpha target', description: 'Track alphatoken in a.js', allow: ['a.js'] });
  memory.writer.recordChecks([{ id: 'chk-alpha', task_id, command: 'node --test alpha', status: 'fail', summary: 'alphatoken failed' }]);

  const call = async (roles, name, args) => {
    let reply;
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const output = new Writable({ write(chunk, _encoding, done) { reply = JSON.parse(chunk); done(); } });
    await serve({ roles, input: Readable.from([JSON.stringify(request) + '\n']), output });
    return reply;
  };
  for (const roles of [worker, lead]) {
    for (const name of ['memory_remember', 'memory_recall']) {
      assert.equal(roles.list().some(tool => tool.name === name), false, name);
      assert.equal(roles.tools[name], undefined, name);
      const reply = await call(roles, name, { key: 'release-steps', summary: 'How to release', body: 'Tag, then publish' });
      assert.deepEqual(reply.error, { code: -32602, message: 'Unknown tool ' + name });
    }
    for (const kind of ['digest', 'extraction', 'memory']) {
      await assert.rejects(roles.tools.memory_search({ query: 'alphatoken', kinds: [kind] }), /Invalid memory_search arguments/, kind);
      await assert.rejects(roles.tools.memory_get({ entity_type: kind, entity_id: 'chk-alpha' }), /Invalid memory_get arguments/, kind);
    }
    const found = await roles.tools.memory_search({ query: 'alphatoken' });
    assert.deepEqual(Object.keys(found).sort(), ['has_more', 'items', 'mode', 'took_ms']);
    assert.deepEqual(found.items.map(item => item.entity_type).sort(), ['check', 'task']);
    assert.equal((await roles.tools.memory_get({ entity_type: 'check', entity_id: 'chk-alpha' })).data.summary, 'alphatoken failed');
  }
  assert.equal(memory.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'memory_key%'").get().n, 0);

  const items = ['X', 'Y', 'Z'].map((letter, index) => ({ entity_type: 'bug', entity_id: 'b' + index, title: 'B', snippet: letter.repeat(6000), paths: [] }));
  const stubbed = createRoleMemoryTools({ binding,
    openMemory: () => ({ available: true, reader: { search: () => ({ mode: 'fts5', took_ms: 1, has_more: false, items }) }, close() {} }) });
  assert.equal((await stubbed.tools.memory_search({ query: 'anything' })).items.length, 3);
  const wire = await rpc(stubbed, 'memory_search', { query: 'anything' });
  assert.ok(Buffer.byteLength(JSON.stringify(wire)) <= 12 * 1024);
  assert.equal(JSON.parse(wire).has_more, true);
  assert.equal(JSON.parse(wire).items.length, 1);
});

test('role_result records structured role-result-read facts for every call without storing answer text', async t => {
  const { root, cwd, env, close } = fixture(t);
  const memory = openDispatchMemory(cwd, { env });
  close.push(memory.close);
  let clock = 1_700_000_000_000;
  const nextTime = () => { clock += 1000; return clock; };
  const activeRuns = new Map();
  const engine = async (args, { onEvent, onTiming, roleArtifacts }) => {
    if (args[0] === 'wait') {
      for (const id of args.slice(1, args.indexOf('--cwd'))) {
        const entry = activeRuns.get(id);
        if (!entry?.ended) continue;
        onTiming({ id, startedAt: clock - 500, endedAt: clock });
        onEvent({ type: 'dispatch.ended', id, reason: 'exit', result: { source: 'finish-role' }, refused: { count: 0 } });
      }
      return 0;
    }
    const id = randomUUID();
    const out = args[args.indexOf('--out') + 1];
    activeRuns.set(id, { id, out, folder: roleArtifacts.folder, ended: false });
    onEvent(started(id, 'claude', { model: 'claude-sonnet-5-5', effort: 'high', fast: false }));
    return 0;
  };
  const lead = createRoleTools({ cwd, env, tempRoot: root, engine, now: nextTime });
  const { id } = await lead.tools.start_role({ seat: 'developer', title: 'Read test', brief: 'Verify result reads', allow: ['a.js'] });
  const runInfo = activeRuns.get(id);

  // 1) Still running -> found: false, source: 'running', empty: true
  const runningRes = await lead.tools.role_result({ id });
  assert.equal(runningRes.answer, null);

  // 2) Ended with empty answer.md -> found: true, source: 'answer-file', empty: true
  runInfo.ended = true;
  fs.writeFileSync(runInfo.out, '   \n', { mode: 0o600 });
  const emptyRes = await lead.tools.role_result({ id });
  assert.equal(emptyRes.answer.trim(), '');

  // 3) Non-empty finish_role JSON -> found: true, source: 'finish-role', empty: false (answer text omitted from fact)
  fs.writeFileSync(path.join(runInfo.folder, 'result.json'), JSON.stringify({
    format: 'agentrix.role-result', version: 1, runId: id, source: 'finish-role', calls: 1, at: clock,
    answer: 'SECRET_ANSWER_BODY_NEVER_LOGGED', findings: [], needsDecision: [], needsApproval: [], verification: { ran: [], unverified: [] },
  }), { mode: 0o600 });
  const fullRes = await lead.tools.role_result({ id });
  assert.equal(fullRes.answer, 'SECRET_ANSWER_BODY_NEVER_LOGGED');

  // 4) Unknown run ID -> found: false, source: 'not-found', empty: true, still rejects
  const missingId = randomUUID();
  await assert.rejects(lead.tools.role_result({ id: missingId }), /No role run/);

  const verify = openDispatchMemory(cwd, { env, readOnly: true });
  close.push(verify.close);
  const rows = verify.db.prepare("SELECT run_id, type, fact_json FROM run_facts WHERE type='role-result-read' ORDER BY occurred_at ASC, rowid ASC").all();
  assert.equal(rows.length, 4);
  const facts = rows.map(row => JSON.parse(row.fact_json));
  assert.deepEqual(facts.map(({ id: runId, found, source, empty }) => ({ runId, found, source, empty })), [
    { runId: id, found: false, source: 'running', empty: true },
    { runId: id, found: true, source: 'answer-file', empty: true },
    { runId: id, found: true, source: 'finish-role', empty: false },
    { runId: missingId, found: false, source: 'not-found', empty: true },
  ]);
  for (const row of rows) {
    assert.equal(row.fact_json.includes('SECRET_ANSWER_BODY_NEVER_LOGGED'), false);
    const parsed = JSON.parse(row.fact_json);
    assert.equal('answer' in parsed, false);
    assert.ok(Number.isSafeInteger(parsed.at));
  }
});
