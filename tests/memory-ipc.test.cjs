require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');

async function withMemory(body) {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-memory-ipc-'));
  const warnings = [];
  const memory = createMainMemory({ userData: path.join(dir, 'app'), report: warning => warnings.push(warning) });
  try {
    initMemoryTestGit(dir);
    await body(memory, { kind: 'local', path: dir }, warnings);
  }
  finally {
    await memory.flush();
    assert.equal(path.dirname(path.resolve(dir)), base);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the memory worker writes facts with timeline entries and reads the promised shapes', async () => {
  await withMemory(async (memory, project) => {
    const fact = { type: 'stop', id: 'run', messageId: 'message', at: 2, reason: 'completed' };
    const entry = { id: 'owner-message', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Owner entry' };
    const written = await memory.openProjectMemory(project, 'write',
      { entries: [entry], facts: [fact, { ...fact, at: 'invalid' }, () => null] });
    assert.deepEqual(written, { available: true, dropped: 2 });
    memory.record(project, project.path, { facts: [{ type: 'withdrawn', id: 'run', messageId: 'message', at: 3 }] });
    const result = await memory.openProjectMemory(project, 'run-facts', { runId: 'run' });
    assert.deepEqual(result, { available: true, facts: [fact, { type: 'withdrawn', id: 'run', messageId: 'message', at: 3 }] });
    const input = { type: 'dispatch-input', id: 'resumed', sessionId: 'worker', entryId: 'u:prompt', inputId: null, origin: 'planner', ownerMessageIds: [], at: 4 };
    const stop = { type: 'stop', id: 'resumed', messageId: 'resumed-stop', at: 5 };
    await memory.openProjectMemory(project, 'write', { facts: [input, stop] });
    assert.deepEqual(await memory.openProjectMemory(project, 'run-facts', { sessionId: 'worker', messageIds: ['message'], types: ['stop', 'withdrawn'] }),
      { available: true, facts: [...result.facts, stop] });
    assert.deepEqual(await memory.openProjectMemory(project, 'worker-sessions', { agent: 'claude' }), { available: true, sessions: [] });
    assert.match((await memory.openProjectMemory(project, 'handoff', {})).markdown, /Owner entry/);
  });
});

test('a control uses SQLite when queuing fails and reports only a failure of both writes', async () => {
  await withMemory(async (memory, project, warnings) => {
    const { dir, dbPath } = resolveDbPath(project.path, { create: true });
    fs.writeFileSync(path.join(dir, 'pending-writes'), 'Queue unavailable');
    const fact = { type: 'stop', id: 'run', messageId: 'message', at: 2, origin: 'owner', reason: 'owner_requested' };
    assert.equal(await memory.recordControlFact(project, project.path, fact), true);
    assert.deepEqual(await memory.openProjectMemory(project, 'run-facts', { runId: 'run' }), { available: true, facts: [fact] });
    assert.deepEqual(warnings, []);
    const db = openMemoryDb(dbPath);
    try { db.exec("CREATE TRIGGER reject_facts BEFORE INSERT ON run_facts BEGIN SELECT raise(ABORT,'fixture failure'); END"); }
    finally { db.close(); }
    assert.equal(await memory.recordControlFact(project, project.path, { ...fact, messageId: 'failed' }), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /写入失败/);
  });
});

test('a desktop stop for an SSH scope is stored there before any receipt and replay has one stop', async () => {
  await withMemory(async (memory, project) => {
    const remote = { kind: 'ssh', path: '/remote/workspace', ssh: { host: 'fixture.invalid' } };
    const fact = { type: 'stop', id: 'remote-run', messageId: 'message', at: 2, origin: 'owner', reason: 'owner_requested' };
    const query = { runId: fact.id };
    assert.equal(await memory.recordControlFact(remote, remote.path, fact), true);
    assert.deepEqual(await memory.openProjectMemory(remote, 'run-facts', query), { available: true, facts: [fact] });
    assert.deepEqual(await memory.openProjectMemory(project, 'run-facts', query), { available: true, facts: [] });
    const receipt = { type: 'control-receipt', id: fact.id, messageId: fact.messageId, status: 'delivered', at: 3 };
    await memory.openProjectMemory(remote, 'write', { facts: [fact, receipt, receipt] });
    assert.deepEqual(await memory.openProjectMemory(remote, 'run-facts', query), { available: true, facts: [fact, receipt] });
  });
});

test('unavailable project reads have empty fact and session lists', async () => {
  const memory = createMainMemory({});
  assert.deepEqual(await memory.openProjectMemory(null, 'run-facts', { runId: 'run' }), { available: false, facts: [] });
  assert.deepEqual(await memory.openProjectMemory(null, 'worker-sessions', { agent: 'claude' }), { available: false, sessions: [] });
});

test('reopening the same project notices new and reappearing team records without an archive change', async () => {
  await withMemory(async (memory, project) => {
    const teamDir = path.join(project.path, '.git', 'agentrix');
    await memory.openProjectMemory(project, 'handoff', {});
    const journal = path.join(teamDir, 'journal.jsonl');
    const write = async (reader, id) => {
      const fact = { type: 'withdrawn', id, messageId: 'msg' };
      fs.writeFileSync(journal, JSON.stringify(fact) + '\n' + JSON.stringify({ type: 'end', id, agent: 'claude', session: id + '-session' }) + '\n');
      assert.deepEqual(await reader.openProjectMemory(project, 'run-facts', { runId: id }), { available: true, facts: [fact] });
    };
    await write(memory, 'role-one');
    await memory.flush();
    assert.equal(fs.existsSync(journal), false);
    const reopened = createMainMemory({ userData: path.join(project.path, 'app') });
    try {
      await write(reopened, 'role-two');
      assert.deepEqual((await reopened.openProjectMemory(project, 'worker-sessions', { agent: 'claude' })).sessions, ['role-one-session', 'role-two-session']);
    } finally { await reopened.flush(); }
    assert.equal(fs.existsSync(journal), false);
  });
});
