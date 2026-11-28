const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { test } = require('node:test');
require('./fixtures/team-isolation.cjs');
const { createRoleMemoryTools, createRoleTools, serve } = require('../integration/role-tools.cjs');
const { createRoleArtifacts, readRoleBinding, roleResultServer, writeRoleBinding } = require('../integration/role-artifacts.cjs');
const { openDispatchMemory, readCodeFingerprint } = require('../integration/dispatch.cjs');
const { ROLE_MCP_TOOLS, workerToolArgs } = require('../electron/features/cli-adapters/workers.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { createRequests } = require('../electron/features/agy-acp/requests.cjs');
const { ROLE_SERVER } = require('../electron/features/agy-acp/session.cjs');
const { started } = require('./helpers/dispatch-events.cjs');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-memory-tools-')));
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
  assert.deepEqual(worker.list().map(tool => tool.name).sort(), ROLE_MCP_TOOLS.filter(name => name !== 'finish_role').sort());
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

test('start_role forwards optional task dependencies and preserves its legacy receipt shape', async t => {
  const { cwd, root, env } = fixture(t);
  const id = randomUUID(), task = randomUUID(), parent = randomUUID(), needed = randomUUID(), calls = [];
  const { tools } = createRoleTools({ cwd, env, tempRoot: root, engine: async (args, { onEvent }) => {
    calls.push(args);
    onEvent(started(id, 'claude', { model: 'claude-sonnet-5-5', effort: 'high', fast: false }));
    return 0;
  } });
  const role = { seat: 'developer', title: 'Dispatch', brief: 'Keep the full brief', allow: ['a.js'] };
  await assert.rejects(tools.start_role({ ...role, task_id: task, parent_task_id: parent }), /only used when creating/);
  const receipt = await tools.start_role({ ...role, task_id: task, depends_on: [needed, needed] });
  assert.deepEqual(Object.keys(receipt).sort(), ['id', 'seat', 'started']);
  assert.equal(receipt.id, id);
  assert.equal(calls[0][calls[0].indexOf('--task-id') + 1], task);
  assert.equal(calls[0][calls[0].indexOf('--depends-on') + 1], needed);
  await tools.start_role({ ...role, parent_task_id: parent });
  assert.equal(calls[1][calls[1].indexOf('--parent-task-id') + 1], parent);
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
  const handBack = (started_at, ended_at) => {
    const { run_id } = memory.writer.createRun({ task_id, started_at });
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
  const linked = memory.writer.appendTimeline({ ...approval, task_id: other.task_id, occurred_at: 5 });
  await roles.tools.update_task({ ...accept, task_id: other.task_id, evidence_ref: linked.id });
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
