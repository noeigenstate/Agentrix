require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { waitFor } = require('../scripts/wait.mjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory, ORPHAN_END_REASON } = require('../electron/features/memory/ipc.cjs');

const memoryModule = require.resolve('../electron/features/memory/ipc.cjs');

// A helper lists its run on the team board with its process ID, as the dispatch helper does.
function board(teamDir, runId, pid) {
  fs.mkdirSync(path.join(teamDir, 'board'), { recursive: true });
  fs.writeFileSync(path.join(teamDir, 'board', runId + '.json'), JSON.stringify({ id: runId, pid, format: 'agentrix.board', version: 1 }));
}

function seed(dbPath, now) {
  const db = openMemoryDb(dbPath);
  const writer = createMemoryWriter(db, { spoolDir: null });
  for (const id of ['live-run', 'dead-helper', 'never-listed']) {
    const { task_id } = writer.planTask({ title: 'Task ' + id, description: id });
    writer.createRun({ run_id: id, task_id, seat: 'backend', agent: 'codex', started_at: now - 60_000 });
  }
  ['以后所有回复都用中文写给主人', '发版前必须跑通内存提取单测', '记忆整理只在空闲时运行'].forEach((body, i) => writer.appendTimeline({
    id: 'ask-' + i, kind: 'owner_ask', speaker_kind: 'owner', body, provenance: 'ipc_send', occurred_at: now - 50_000 + i, recorded_at: now - 50_000 + i,
  }));
  for (let i = 0; i < 5; i++) {
    writer.appendTimeline({
      id: 'lead-' + i, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provider_session_id: 'lead-session-' + i,
      body: 'Lead reply ' + i, provenance: 'native_event', occurred_at: now - 40_000, recorded_at: now - 40_000,
    });
  }
  return db;
}

const nudge = id => ({ entries: [{ id, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', body: id, provenance: 'native_event' }] });

test('an open run row whose helper is gone blocks no memory job and is closed; a living helper still blocks all of them', async t => {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-live-runs-'));
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const gone = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  initMemoryTestGit(dir);
  const { dbPath, teamDir } = resolveDbPath(dir, { create: true });
  const seededAt = Date.now();
  const db = seed(dbPath, seededAt);
  board(teamDir, 'live-run', helper.pid);
  board(teamDir, 'dead-helper', gone);
  const ticks = [], calls = [], userData = path.join(dir, 'app');
  const memory = createMainMemory({
    userData, report: () => {},
    startWorker: requestSignal => {
      const thread = new Worker(memoryModule, { workerData: {
        memoryHost: true, userData, requestSignal, consolidateIdleMs: 30, consolidateSliceGapMs: 5,
        extractIdleMs: 40, extractMinOwnerTurns: 3, notifyIdleTick: true,
      } });
      thread.on('message', msg => { if (msg?.type === 'memory_idle_tick') ticks.push(msg); });
      return thread;
    },
    runMemoryCall: async ({ jobKind }) => {
      calls.push(jobKind);
      return { ok: true, text: jobKind === 'consolidate_tier2' ? '{"operations":[]}' : '{"extractions":[]}', receipt: { observedModel: 'model-x' } };
    },
  });
  const run = id => ({ ...db.prepare('SELECT ended_at,end_reason FROM runs WHERE id=?').get(id) });
  const project = { kind: 'local', path: dir };
  t.after(async () => {
    helper.kill();
    await memory.flush(2000);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await memory.openProjectMemory(project, 'handoff', {});
  const opened = Date.now();
  for (const id of ['dead-helper', 'never-listed']) {
    const row = run(id);
    assert.equal(row.end_reason, ORPHAN_END_REASON);
    assert.ok(row.ended_at >= seededAt && row.ended_at <= opened, 'ended at the time it was found');
  }
  assert.equal(run('live-run').ended_at, null);

  await memory.openProjectMemory(project, 'write', nudge('nudge-1'));
  // Idle checks repeat every 30 ms while held back, so three of them span the 40 ms wait of extraction and the dream.
  await waitFor(() => ticks.filter(tick => tick.skippedActiveRun).length >= 3, 'a living helper holds the jobs back', 5000);
  assert.deepEqual(calls, [], 'no extraction or dream while the role lives');
  assert.equal(db.prepare("SELECT count(*) AS n FROM consolidation_state WHERE key LIKE 'tier1.%'").get().n, 0);

  helper.kill();
  await new Promise(resolve => helper.once('exit', resolve));
  await memory.openProjectMemory(project, 'write', nudge('nudge-2'));
  await waitFor(() => calls.includes('consolidate_tier2'), 'extraction and the dream run once the helper is gone', 8000);
  assert.equal(run('live-run').end_reason, ORPHAN_END_REASON);
  assert.ok(db.prepare("SELECT count(*) AS n FROM consolidation_state WHERE key LIKE 'tier1.%'").get().n > 0, 'rule consolidation ran');
  assert.ok(calls.includes('extract_owner'));
});
