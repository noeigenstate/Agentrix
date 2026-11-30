const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promptText, rememberClaudeSource } = require('../electron/prompt-queue.cjs');
const { listClaudeSessions, encodeClaudeCwd, useWorkerSessions } = require('../electron/claude-sessions.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

test('host identities distinguish default SDK owner messages from workers and unknown old records', () => {
  const owner = randomUUID(), worker = randomUUID();
  rememberClaudeSource(owner, 'gui'); rememberClaudeSource(worker, 'dispatch');
  const record = { turnOrigin: 'sdk', promptSource: 'sdk', entrypoint: 'sdk-ts' };
  assert.equal(promptText('Owner input', { ...record, sessionId: owner }), 'Owner input');
  assert.equal(promptText('Brief', { ...record, sessionId: worker }), null);
  assert.equal(promptText('Unknown', { ...record, sessionId: randomUUID() }), null);
  assert.equal(promptText('Incomplete old SDK provenance', { promptSource: 'sdk', entrypoint: 'sdk-ts' }), null);
  assert.equal(promptText('Legacy owner', { ...record, entrypoint: 'agentrix-sdk' }), 'Legacy owner');
  assert.equal(promptText('A worker cannot inherit ownership', { ...record, sessionId: worker, entrypoint: 'agentrix-sdk' }), null);
  assert.equal(promptText('Injection', { ...record, sessionId: owner, isMeta: true }), null);
});

function sessionFolder(t, prefix, ids) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  initMemoryTestGit(root);
  const home = path.join(root, 'fake-home'), folder = path.join(home, 'projects', encodeClaudeCwd(root)); fs.mkdirSync(folder, { recursive: true });
  for (const id of ids) fs.writeFileSync(path.join(folder, id + '.jsonl'), JSON.stringify({ type: 'user', sessionId: id, message: { content: 'The identical normal human text' } }) + '\n');
  t.after(() => useWorkerSessions(async () => []));
  return { root, home };
}

test('role sessions in the project record stay out of restore and project memory without inspecting their text or a journal', async t => {
  const worker = randomUUID(), owner = randomUUID(), { root, home } = sessionFolder(t, 'agx-provenance-', [worker, owner]), asked = [];
  const facts = createRunFacts({ projectOf: () => null, memory: { record() {}, async openProjectMemory(project, op, query, cwd) {
    asked.push({ project, op, query, cwd }); return { available: true, sessions: [worker] };
  } } });
  useWorkerSessions(facts.workerSessions);
  assert.equal(fs.existsSync(path.join(root, '.git/agentrix/journal.jsonl')), false);
  assert.deepEqual((await listClaudeSessions(root, null, home)).map(row => row.id), [owner]);
  assert.deepEqual(asked[0], { project: { kind: 'local', path: root }, op: 'worker-sessions', query: { agent: 'claude' }, cwd: root });
  const memory = require('../electron/features/agents/project-memory.cjs');
  await memory.gather(path.join(root, 'archive'), root, { claudeHome: home, codexHome: path.join(root, 'empty-codex') });
  const rounds = await memory.readArchive(path.join(root, 'archive'), root);
  assert.ok(rounds.every(row => row.session !== worker));
});

test('an unavailable project record still lists the sessions, hiding only roles this process saw start', async t => {
  const [seen, owner] = [randomUUID(), randomUUID()], { root, home } = sessionFolder(t, 'agx-no-record-', [seen, owner]);
  rememberClaudeSource(seen, 'dispatch');
  for (const lookup of [async () => { throw new Error('memory_unavailable'); }, () => null, async () => ({ available: false })]) {
    useWorkerSessions(lookup);
    assert.deepEqual((await listClaudeSessions(root, null, home)).map(row => row.id), [owner]);
  }
});

test('host owner identities survive a fresh process without a query or a transcript marker', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-owner-source-')); t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const id = randomUUID(), runtimeFile = path.join(__dirname, '../electron/features/claude-sdk/index.cjs'), promptFile = path.join(__dirname, '../electron/prompt-queue.cjs');
  require(runtimeFile).createClaudeRuntime({ directory: root }).create({ owner: 'gui', cwd: root, providerSessionId: id }, () => {});
  const script = `require(${JSON.stringify(runtimeFile)}).createClaudeRuntime({directory:${JSON.stringify(root)}});process.stdout.write(String(require(${JSON.stringify(promptFile)}).promptText('Owner after restart',{sessionId:${JSON.stringify(id)},turnOrigin:'sdk',promptSource:'sdk',entrypoint:'sdk-ts'})));`;
  assert.equal(execFileSync(process.execPath, ['-e', script], { windowsHide: true, encoding: 'utf8' }), 'Owner after restart');
});

test('only an authenticated confirmed dispatch start registers a live worker identity in real main composition', t => {
  const id = randomUUID(), sessionId = randomUUID(), session = { terminalId: 't', projectId: 'p', sessionKey: 'fake-session-key' };
  const calls = new AgentCalls({ local: false });
  t.after(() => calls.dispose());
  const context = { sessions: new Map([['t', session]]), store: { projects: [{ id: 'p' }] },
    callsOf: () => calls, broadcast() {}, rememberClaudeSource,
    require: () => require('../electron/features/agents/dispatch-events.cjs') };

  context.onEvent = createShellEvents(context).onEvent;
  defineMain(context, 'acceptDispatchEvent');
  const event = { type: 'dispatch-start', id, sessionId, projectId: 't', sessionKey: 'fake-session-key', agent: 'claude', role: '执行',
    model: 'claude-sonnet', effort: 'high', fast: false, title: 'Offline task', cwd: '/offline', brief: '/offline/brief', out: '/offline/out', startedAt: 1 };
  const record = { sessionId, turnOrigin: 'sdk', promptSource: 'sdk', entrypoint: 'agentrix-sdk' };
  context.onEvent({ ...event, sessionKey: 'wrong' }); assert.equal(promptText('Legacy record', record), 'Legacy record');
  context.onEvent({ ...event, id: randomUUID(), unconfirmed: true }); assert.equal(promptText('Legacy record', record), 'Legacy record');
  context.onEvent(event); assert.equal(promptText('Legacy record', record), null);
});
