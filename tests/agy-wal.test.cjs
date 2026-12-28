const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { temporary, session, recordSession, fakeProcess } = require('./helpers/agy-runtime.cjs');
const { agyProfileDir } = require('../electron/features/agy-acp/profile.cjs');
const { createAgyRuntime, occupied, lockKey } = require('../electron/features/agy-acp/index.cjs');
const { emptyConversationLog, emptyIdleLog } = require('../electron/features/agy-acp/wal.cjs');
const { sweepLogs, startLogSweep } = require('../electron/features/agy-acp/log-sweep.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const ROWS = 60, HOUR = 3600000;
const emptyIdle = conversation => emptyIdleLog(conversation, { occupied, lockKey });
const other = n => SESSION.slice(0, -1) + n;
const size = file => fs.statSync(file).size;
const rows = file => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT count(*) AS n, count(DISTINCT x) AS d FROM steps').get(); } finally { db.close(); }
};
const whole = file => assert.deepEqual({ ...rows(file) }, { n: ROWS, d: ROWS });

// A conversation as a forced stop leaves it: the database and its log, copied while the connection that wrote them is still open.
// `stored` rows are in the database itself, the others only in its log.
function leave(profile, sessionId = SESSION, ageMs = HOUR, stored = 0) {
  const folder = path.join(profile, 'antigravity-cli', 'conversations'), file = path.join(folder, sessionId + '.db'), made = file + '.made';
  fs.mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(made);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF; CREATE TABLE steps (x)');
  for (let n = 0; n < ROWS; n++) {
    if (n && n === stored) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.prepare('INSERT INTO steps VALUES (?)').run(n + 'y'.repeat(9000));
  }
  for (const part of ['', '-wal']) fs.copyFileSync(made + part, file + part);
  db.close();
  fs.rmSync(made);
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file + '-wal', at, at);
  assert.ok(size(file + '-wal') > 200000);
  return file;
}
async function place(t, projectId = 'project') {
  // Closed before the folder goes, which a running process keeps.
  const runtimes = [];
  t.after(() => Promise.all(runtimes.map(runtime => runtime.close().catch(() => {}))));
  const dataDir = await temporary(t), profile = agyProfileDir({ dataDir, projectId });
  return { dataDir, profile, runtimes, file: leave(profile), conversation: { dataDir, profile, sessionId: SESSION } };
}
// A session on a fake agy that resumes the conversation.
async function resume({ dataDir, profile, runtimes }, spec, { emptyLog, ...options } = {}) {
  await recordSession(profile, SESSION);
  const made = session(dataDir, { providerSessionId: SESSION, ...spec },
    { resolveExecutable: () => process.execPath, spawnProcess: fakeProcess(path.join(dataDir, 'trace.jsonl'), 'normal'), ...options });
  Object.assign(made.runtime, { emptyLog });
  runtimes.push(made.runtime);
  return made.runtime;
}

test('a large log without an owner ends at 0 bytes, stays in place and loses no row', async t => {
  const { file, conversation } = await place(t);
  await emptyConversationLog(conversation);
  assert.deepEqual([size(file + '-wal'), fs.existsSync(file + '-shm')], [0, true]);
  whole(file);
});

test('with an open writer nothing is lost, and it goes on writing', async t => {
  const { file, conversation } = await place(t);
  const writer = new DatabaseSync(file);
  try {
    writer.exec("BEGIN IMMEDIATE; INSERT INTO steps VALUES ('open')");
    await emptyConversationLog(conversation);
    assert.ok(size(file + '-wal') > 0, 'a busy log is left');
    writer.exec('COMMIT');
    await emptyConversationLog(conversation);
    writer.exec("INSERT INTO steps VALUES ('after')");
  } finally { writer.close(); }
  assert.equal(rows(file).d, ROWS + 2);
});

test('a damaged or read-only database, a link and a file outside the agy data folder stay byte for byte', async t => {
  const { dataDir, profile, file, conversation } = await place(t);
  const kept = async (damage, target = conversation, at = file) => {
    damage();
    const before = ['', '-wal'].map(part => fs.readFileSync(at + part));
    await emptyConversationLog(target);
    for (const [index, part] of ['', '-wal'].entries()) assert.ok(before[index].equals(fs.readFileSync(at + part)), String(damage));
  };
  await kept(() => fs.chmodSync(file, 0o444));
  fs.chmodSync(file, 0o644);
  const log = fs.readFileSync(file + '-wal');
  await kept(() => fs.writeFileSync(file + '-wal', Buffer.concat([Buffer.alloc(32), log.subarray(32)])));
  fs.writeFileSync(file + '-wal', log);
  await kept(() => fs.writeFileSync(file, ''));
  const outside = path.join(dataDir, 'elsewhere'), kin = leave(outside), linked = agyProfileDir({ dataDir, projectId: 'linked' });
  await kept(() => {}, { dataDir, profile: outside, sessionId: SESSION }, kin);
  fs.symlinkSync(outside, linked, 'junction');
  await kept(() => {}, { dataDir, profile: linked, sessionId: SESSION }, kin);
  assert.ok(fs.existsSync(profile));
});

test('a database damaged where its log does not cover it keeps its log, and both stay byte for byte', async t => {
  const { dataDir, profile } = await place(t);
  const damages = [
    file => { const bytes = fs.readFileSync(file); fs.writeFileSync(file, bytes.fill(0xff, bytes.length / 2, bytes.length / 2 + 8192)); },
    file => fs.truncateSync(file, Math.floor(size(file) / 8192) * 4096),
  ];
  for (const [n, damage] of [() => {}, ...damages].entries()) {
    const sessionId = other(n), file = leave(profile, sessionId, HOUR, ROWS / 2);
    damage(file);
    const before = ['', '-wal'].map(part => fs.readFileSync(file + part));
    await emptyConversationLog({ dataDir, profile, sessionId });
    if (!n) { assert.equal(size(file + '-wal'), 0); whole(file); continue; }
    for (const [index, part] of ['', '-wal'].entries()) assert.ok(before[index].equals(fs.readFileSync(file + part)), String(damage) + part);
  }
});

test('a log damaged in the middle is emptied as SQLite reads it: what comes before the damage is kept', async t => {
  const { file, conversation } = await place(t), log = fs.readFileSync(file + '-wal');
  fs.writeFileSync(file + '-wal', log.fill(0xff, log.length / 2, log.length / 2 + 4096));
  const before = rows(file);
  assert.ok(before.n > 0 && before.n < ROWS);
  await emptyConversationLog(conversation);
  assert.deepEqual([size(file + '-wal'), { ...rows(file) }], [0, { ...before }]);
});

test('a database, log or index with a second hard link is left alone', async t => {
  const { dataDir, file, conversation } = await place(t), kin = path.join(dataDir, 'kin');
  for (const part of ['', '-wal', '-shm']) {
    if (part === '-shm') fs.writeFileSync(file + part, '');
    fs.linkSync(file + part, kin);
    const before = ['', '-wal'].map(name => fs.readFileSync(file + name));
    await emptyConversationLog(conversation);
    for (const [index, name] of ['', '-wal'].entries()) assert.ok(before[index].equals(fs.readFileSync(file + name)), part + ' linked');
    fs.rmSync(kin);
  }
  fs.rmSync(file + '-shm');
  await emptyConversationLog(conversation);
  assert.equal(size(file + '-wal'), 0, 'the same files with one link each are emptied');
  whole(file);
});

test('a close empties the log of its own conversation once the process has gone, and it opens again', { timeout: 20000 }, async t => {
  const at = await place(t), neighbour = leave(at.profile, other(1));
  for (let round = 0; round < 2; round++) {
    const runtime = await resume(at);
    await runtime.resume();
    assert.equal(size(at.file + '-wal') > 0, round === 0);
    await runtime.close();
    assert.deepEqual([runtime.executionExited, size(at.file + '-wal')], [true, 0]);
  }
  whole(at.file);
  assert.ok(size(neighbour + '-wal') > 0);
});

test('a checkpoint that fails or hangs leaves the close alone, and an opening waits for its end', { timeout: 20000 }, async t => {
  const at = await place(t), failed = await resume(at, {}, { emptyLog: () => { throw new Error('disk'); } });
  await failed.resume();
  await failed.close();
  const held = Promise.withResolvers(), slow = await resume(at, {}, { emptyLog: () => held.promise });
  await slow.resume();
  await slow.close();
  assert.equal(slow.snapshot().state, 'stopped');
  const next = await resume(at), opened = next.resume();
  held.resolve();
  assert.deepEqual(await opened, { providerSessionId: SESSION });
});

test('a close is not held by an emptying its opening or its wake still waits for', { timeout: 20000 }, async t => {
  const at = await place(t), held = Promise.withResolvers();
  // Let go with the runtimes, so that a close it holds fails the test at once.
  at.runtimes.push({ close: async () => held.resolve() });
  const key = lockKey(fs.realpathSync(at.profile), SESSION);
  const closes = async (runtime, opening) => {
    const refused = assert.rejects(opening, /session_closed/), late = Promise.withResolvers(), timer = setTimeout(late.resolve, 3000, 'held');
    assert.equal(await Promise.race([runtime.close(), late.promise]), undefined);
    clearTimeout(timer);
    await refused;
    assert.deepEqual([runtime.snapshot().state, runtime.executionExited, occupied.get(key)], ['stopped', true, held.promise]);
  };
  const waits = runtime => {
    const { reserve } = runtime, reached = Promise.withResolvers();
    runtime.reserve = (...args) => { reached.resolve(); return reserve.apply(runtime, args); };
    return reached.promise;
  };
  const owner = await resume(at, { owner: 'gui' });
  await owner.resume();
  owner.loadable = true;
  assert.equal(await owner.park(), true);
  occupied.set(key, held.promise);
  t.after(() => occupied.delete(key));
  const reopened = await resume(at);
  for (const [runtime, open] of [[owner, () => owner.wake()], [reopened, () => reopened.resume()]]) {
    const reached = waits(runtime), opening = open();
    opening.catch(() => {});
    await reached;
    await closes(runtime, opening);
  }
});

test('SSH and a process that did not stop leave the log alone', { timeout: 20000 }, async t => {
  const at = await place(t), asked = [], emptyLog = conversation => { asked.push(conversation); };
  const spawnProcess = fakeProcess(path.join(at.dataDir, 'trace.jsonl'), 'normal');
  const remote = await resume(at, { kind: 'ssh' }, { emptyLog, launchRemote: async () => {
    const child = spawnProcess(process.execPath, ['acp'], { cwd: at.dataDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const gone = new Promise(resolve => child.once('exit', resolve));
    return { cwd: at.dataDir, child: Object.assign(child, { opened: Promise.resolve(), dispose() {}, stop: () => { child.kill(); return gone; } }) };
  } });
  await remote.resume();
  await remote.close();
  let stuck = true;
  const local = await resume(at, {}, { emptyLog, stopChild: async child => {
    if (stuck) throw new Error('process_stop_timeout');
    const gone = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await gone;
  } });
  await local.resume();
  await assert.rejects(local.close(), /process_stop_timeout/);
  await emptyIdle(at.conversation);
  assert.ok(size(at.file + '-wal') > 0, 'the conversation is still held');
  stuck = false;
  await local.close();
  assert.equal(asked.length, 0);
  await emptyIdle(at.conversation);
  assert.equal(size(at.file + '-wal'), 0, 'the sweep takes what it left');
});

test('the sweep empties old logs one at a time and leaves conversations in use and fresh logs', { timeout: 20000 }, async t => {
  const at = await place(t), { dataDir, profile } = at;
  const runtime = await resume(at);
  await runtime.resume();
  const idle = [leave(profile, other(1)), leave(agyProfileDir({ dataDir }), other(2)), leave(path.join(dataDir, 'agy', 'role'), other(3))];
  const fresh = leave(profile, other(4), 0);
  let working = 0, pauses = 0;
  await sweepLogs({ dataDir, pause: async () => { pauses++; }, empty: async conversation => {
    assert.equal(++working, 1);
    await emptyIdle(conversation);
    working--;
  } });
  assert.deepEqual(idle.map(file => size(file + '-wal')), [0, 0, 0]);
  idle.forEach(whole);
  assert.ok(pauses >= idle.length);
  assert.ok([at.file, fresh].every(file => size(file + '-wal') > 0));
});

test('a conversation opened during the sweep starts normally', { timeout: 20000 }, async t => {
  const at = await place(t), runtime = await resume(at);
  let opened;
  await sweepLogs({ dataDir: at.dataDir, pause: async () => {}, empty: conversation => {
    const emptied = emptyIdle(conversation);
    opened = runtime.resume();
    return emptied;
  } });
  assert.deepEqual(await opened, { providerSessionId: SESSION });
  whole(at.file);
});

test('the sweep stops when the app quits', async t => {
  const { dataDir, profile } = await place(t), app = new EventEmitter(), asked = [], paused = Promise.withResolvers();
  leave(profile, other(1));
  let swept;
  startLogSweep({ dataDir, app, setTimer: run => { swept = run(); }, clearTimer() {}, pause: () => paused.promise,
    empty: async ({ sessionId }) => { asked.push(sessionId); app.emit('before-quit'); } });
  paused.resolve();
  await swept;
  assert.equal(asked.length, 1);
});

test('only the app itself starts a sweep, and one for all its runtimes', async t => {
  const { dataDir } = await place(t), app = new EventEmitter(), id = require.resolve('electron'), before = require.cache[id];
  createAgyRuntime({ dataDir });
  assert.equal(app.listenerCount('before-quit'), 0);
  require.cache[id] = { id, loaded: true, exports: { app } };
  process.type = 'browser';
  t.after(() => { delete process.type; if (before) require.cache[id] = before; else delete require.cache[id]; });
  for (let round = 0; round < 2; round++) createAgyRuntime({ dataDir });
  assert.equal(app.listenerCount('before-quit'), 1);
  app.emit('before-quit');
});
