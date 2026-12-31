// The notice of a record that was not saved: which failures lose one, what the owner reads and what the diagnostic log keeps.
require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { createMainMemory, createMemoryOperations } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createDiagnosticLog } = require('../electron/features/native-session/diagnostics.cjs');

const memoryModule = require.resolve('../electron/features/memory/ipc.cjs');
const entry = (id, more) => ({ id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'private words', occurred_at: 5, ...more });

// A project folder without Git. `setup` changes the memory thread before the module loads there.
async function withMemory(t, setup, body) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-memory-notice-'));
  const warnings = [], lines = [], exits = [], userData = path.join(dir, 'app');
  const memory = createMainMemory({ userData, report: warning => warnings.push(warning), log: line => lines.push(line), startWorker: () => {
    const thread = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
      (${setup})(require, parentPort); require(workerData.module);`, { eval: true, workerData: { memoryHost: true, userData, module: memoryModule } });
    exits.push(once(thread, 'exit').catch(() => {}));
    return thread;
  } });
  t.after(async () => {
    await memory.flush();
    await Promise.all(exits);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const project = { kind: 'local', path: dir };
  const saved = () => {
    const dbPath = path.join(dir, '.agentrix', 'memory.db');
    if (!fs.existsSync(dbPath)) return [];
    using db = openMemoryDb(dbPath, { readOnly: true });
    return db.prepare('SELECT id FROM timeline ORDER BY seq').all().map(row => row.id);
  };
  // The thread answers in order, so a read after a write comes back when the write is settled.
  const settled = () => memory.openProjectMemory(project, 'worker-sessions', {});
  await body({ memory, project, warnings, lines, saved, settled });
}

const slowGit = require => {
  const childProcess = require('node:child_process'), run = childProcess.execFileSync;
  let asked = 0;
  childProcess.execFileSync = (file, ...args) => {
    if (file !== 'git' || asked++) return run(file, ...args);
    throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'spawnSync git' });
  };
};

test('a Git lookup that ran out of time loses the record, and the notice and the log say so', async t => {
  await withMemory(t, slowGit, async ({ memory, project, warnings, lines, saved, settled }) => {
    memory.record(project, project.path, { entries: [entry('lost')] });
    await settled();
    memory.record(project, project.path, { entries: [entry('kept')] });
    await settled();
    assert.deepEqual(saved(), ['kept']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^有些项目记录未能保存。没能从 Git 得知/);
    assert.deepEqual(lines, [{ event: 'memory_write_failed', reason: 'memory_location_unknown' }]);
  });
});

test('a round without anything to save gives no notice when its place is unknown', async t => {
  await withMemory(t, slowGit, async ({ memory, project, warnings, lines, settled }) => {
    memory.record(project, project.path, { entries: [] });
    await settled();
    assert.deepEqual([warnings, lines], [[], []]);
  });
});

test('a refused value loses its batch and is named as refused, without the words of the message', async t => {
  await withMemory(t, () => {}, async ({ memory, project, warnings, lines, saved, settled }) => {
    memory.record(project, project.path, { entries: [entry('beside'), entry('refused', { files: ['../private-name.txt'] })] });
    memory.record(project, project.path, { entries: [entry('unknown-kind', { kind: 'no-such-kind' })] });
    memory.record(project, project.path, { entries: [entry('not-cloneable', { metadata: { run() {} } })] });
    await settled();
    assert.deepEqual(saved(), []);
    assert.equal(warnings.length, 3);
    for (const warning of warnings) assert.match(warning, /不符合记录的格式要求/);
    const reasons = lines.map(line => line.reason).sort();
    assert.deepEqual(reasons, ['DataCloneError', 'ERR_SQLITE_ERROR, sqlite 275', 'memory.invalid_path']);
  });
});

test('two writes with one ID keep the first record and give no notice, whichever comes first', async t => {
  await withMemory(t, () => {}, async ({ memory, project, warnings, lines, saved, settled }) => {
    const toLead = id => entry(id, { provider_session_id: 'session', turn_id: 'turn', speaker_agent: 'claude' });
    const inRoom = id => entry(id, { metadata: { roomEntry: { id } } });
    for (const [id, first, second] of [['a', toLead, inRoom], ['b', inRoom, toLead]]) {
      memory.record(project, project.path, { entries: [first(id)] });
      memory.record(project, project.path, { entries: [second(id)] });
    }
    await settled();
    assert.deepEqual(saved(), ['a', 'b']);
    assert.deepEqual([warnings, lines], [[], []]);
  });
});

test('a memory thread that stops on its own loses the record in hand; the next one is saved', async t => {
  const crash = (_require, port) => port.on('message', ({ data }) => { if (data?.entries?.[0].id === 'in-hand') process.exit(1); });
  await withMemory(t, crash, async ({ memory, project, warnings, lines, saved, settled }) => {
    memory.record(project, project.path, { entries: [entry('in-hand')] });
    assert.equal((await settled()).available, false);
    memory.record(project, project.path, { entries: [entry('next')] });
    await settled();
    assert.deepEqual(saved(), ['next']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /后台程序意外停止/);
    assert.deepEqual(lines, [{ event: 'memory_write_failed', reason: 'memory_writer_stopped' }]);
  });
});

test('a record cut off while the app closes shows no notice and still leaves its line', async () => {
  const warnings = [], lines = [], told = Promise.withResolvers();
  const thread = Object.assign(new EventEmitter(), { ref() {}, unref() {}, postMessage() {}, async terminate() { this.emit('exit', 1); } });
  const memory = createMainMemory({ userData: os.tmpdir(), report: warning => { warnings.push(warning); told.resolve(); }, log: line => lines.push(line), startWorker: () => thread });
  const record = id => memory.record({ kind: 'local', path: os.tmpdir() }, os.tmpdir(), { entries: [entry(id)] });
  record('crashed');
  thread.emit('error', new TypeError('private words'));
  await told.promise;
  assert.equal(warnings.length, 1);
  record('cut-off');
  await memory.flush(1);
  assert.equal(warnings.length, 1);
  assert.deepEqual(lines.map(line => line.reason), ['memory_writer_stopped, TypeError', 'memory_writer_stopped']);
});

test('any other failure names its code in the notice, and the log file keeps it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-memory-notice-log-')), file = path.join(dir, 'native-session.log');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings = [], told = Promise.withResolvers(), thread = Object.assign(new EventEmitter(), { ref() {}, unref() {}, async terminate() {},
    postMessage({ id }) { queueMicrotask(() => this.emit('message', { id, error: { code: 'EIO', syscall: 'write', message: 'x' } })); } });
  const memory = createMainMemory({ userData: dir, log: createDiagnosticLog({ file }).record, startWorker: () => thread,
    report: warning => { warnings.push(warning); told.resolve(); } });
  memory.record({ kind: 'local', path: dir }, dir, { entries: [entry('unreadable-disk')] });
  await told.promise;
  assert.deepEqual(warnings, ['有些项目记录未能保存（原因：EIO, write）。请重新打开项目，若仍出现请联系支持。']);
  const [line, ...others] = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual([line.event, line.reason, others.length], ['memory_write_failed', 'EIO, write', 0]);
});

test('a failed backup loses no record: without a cause the owner can act on it only leaves its line, once per period', t => {
  let onError, now = 1_000_000;
  const warnings = [], lines = [];
  const operate = createMemoryOperations(os.tmpdir(), {
    storage: require('../electron/features/memory/db.cjs'),
    createBackupScheduler(options) { onError = options.onError; return { async flushAll() {}, dispose() {} }; },
  }, warning => warnings.push(warning), {
    clock: { now: () => now, setTimeout, clearTimeout }, backupErrorThrottleMs: 60_000, warn() {}, log: line => lines.push(line),
  });
  t.after(() => operate('flush', 100));
  const late = Object.assign(new Error('Too slow'), { code: 'memory.backup_timeout' });
  onError('a.db', late);
  onError('a.db', late);
  assert.deepEqual(warnings, []);
  assert.deepEqual(lines, [{ event: 'memory_backup_failed', reason: 'memory.backup_timeout' }]);
  now += 60_001;
  onError('a.db', late);
  assert.equal(lines.length, 2);
  onError('a.db', Object.assign(new Error('Disk full'), { code: 'ENOSPC' }));
  assert.match(warnings[0], /磁盘空间/);
  assert.deepEqual([warnings.length, lines.at(-1).reason], [1, 'ENOSPC']);
});
