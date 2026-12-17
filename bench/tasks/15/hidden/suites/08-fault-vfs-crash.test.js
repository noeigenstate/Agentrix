import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

const isCode = code => error => error instanceof VaultError && error.code === code;
const ioError = isCode('IO_ERROR');
const open = vfs => openDatabase('virtual://db', { vfs });
const payload = id => `${id}:${(id >= 100 ? 'y' : 'x').repeat(id >= 100 ? 900 : 60 + (id % 40))}`;
const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);
const expectRows = ids => [...ids].sort((a, b) => a - b).map(id => [id, payload(id)]);
const rowsOf = db => db.exec('SELECT id, v FROM t ORDER BY id').rows;

function insertIds(db, ids) {
  db.exec(`INSERT INTO t (id, v) VALUES ${ids.map(() => '(?, ?)').join(', ')}`, ids.flatMap(id => [id, payload(id)]));
}

function withDb(vfs, fn) {
  const db = open(vfs);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// Ten commits of three rows each; returns the committed ids.
function seed(db) {
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  for (let i = 0; i < 10; i += 1) insertIds(db, range(i * 3 + 1, 3));
  return range(1, 30);
}

// A crashed or corrupted database may fail to close; after a crash restoreDurable undoes anything close wrote.
function abandon(db) {
  try {
    db.close();
  } catch {
    // The crash already ended this process, so a failing close has no observer.
  }
}

// Runs body on an open database and snapshots the durable state at that instant, the crash point.
function runThenCrash(vfs, body) {
  const db = open(vfs);
  try {
    const value = body(db);
    return { snap: vfs.snapshotDurable(), value };
  } finally {
    abandon(db);
  }
}

function replay(vfs, snap, plan) {
  vfs.restoreDurable(snap);
  vfs.crash(plan);
}

// Crash points over the pending writes: several kept prefixes, each with its last write cut short or XOR-damaged.
function crashPlans(snap) {
  const n = snap.unsynced.length;
  const prefixes = [...new Set([0, 1, 2, Math.floor(n / 2), n - 1, n])].filter(p => p >= 0 && p <= n);
  const plans = [];
  for (const keepUnsyncedPrefix of prefixes) {
    plans.push({ keepUnsyncedPrefix });
    const last = snap.unsynced.slice(0, keepUnsyncedPrefix).filter(write => write.name !== null).at(-1);
    if (!last) continue;
    const len = last.bytes.length;
    for (const keepBytes of new Set([0, Math.min(511, len), Math.max(0, len - 512), Math.max(0, len - 1)])) {
      plans.push({ keepUnsyncedPrefix, tearLastWrite: { keepBytes } });
    }
    for (const keepBytes of new Set([len, Math.max(0, len - 100)])) {
      plans.push({ keepUnsyncedPrefix, tearLastWrite: { keepBytes, corruptTail512: true } });
    }
  }
  return plans;
}

// Reopens after a crash: integrity holds, every committed row is intact and the in-flight rows are all or nothing.
function verifyRecovered(vfs, committed, inflight = [], label = '') {
  return withDb(vfs, db => {
    assert.equal(db.integrityCheck().ok, true, `integrity ${label}`);
    const rows = rowsOf(db);
    const kept = rows.filter(([id]) => inflight.includes(id)).length;
    assert.ok(kept === 0 || kept === inflight.length, `in-flight rows are partial (${kept}) ${label}`);
    assert.deepEqual(rows, expectRows(kept ? [...committed, ...inflight] : committed), `rows ${label}`);
    return kept > 0;
  });
}

function replayAll(vfs, snap, committed, inflight = [], keep = () => true) {
  const plans = crashPlans(snap).filter(keep);
  for (const plan of plans) {
    replay(vfs, snap, plan);
    const present = verifyRecovered(vfs, committed, inflight, JSON.stringify(plan));
    if (plan.keepUnsyncedPrefix === 0) assert.equal(present, false, 'nothing unsynced may survive');
  }
  return plans.length;
}

// Commits the seed, then fails the sync of one more commit and snapshots at the exact sync-entry crash point.
function failedCommit(vfs, inflight) {
  let faultSnap = null;
  const { value } = runThenCrash(vfs, db => {
    const committed = seed(db);
    vfs.injectFault({ onOp: 'sync', code: 'EIO' });
    assert.throws(() => insertIds(db, inflight), ioError);
    faultSnap = vfs.lastFaultSnapshot();
    assert.ok(faultSnap && faultSnap.unsynced.length > 0, 'the failed commit left pending writes');
    vfs.clearFaults();
    return committed;
  });
  return { snap: faultSnap, value };
}

test('writes never synced are lost and the interrupted commit rolls back', () => {
  const vfs = createFaultVfs();
  const inflight = range(100, 10);
  const { snap, value: committed } = failedCommit(vfs, inflight);
  replay(vfs, snap, { keepUnsyncedPrefix: 0 });
  assert.equal(verifyRecovered(vfs, committed, inflight), false);
});

test('an active transaction leaves nothing behind after a crash', () => {
  const vfs = createFaultVfs();
  const pending = range(100, 60);
  const { snap, value: committed } = runThenCrash(vfs, db => {
    const ids = seed(db);
    const tx = db.begin();
    tx.exec(`INSERT INTO t (id, v) VALUES ${pending.map(() => '(?, ?)').join(', ')}`, pending.flatMap(id => [id, payload(id)]));
    tx.exec('DELETE FROM t WHERE id <= 10');
    insertIds(db, [50]);
    db.checkpoint();
    insertIds(db, [51]);
    return [...ids, 50, 51];
  });
  replayAll(vfs, snap, committed);
  withDb(vfs, db => assert.equal(db.stats().activeTransactions, 0));
});

test('every acknowledged commit survives a crash', () => {
  const vfs = createFaultVfs();
  const { snap, value: committed } = runThenCrash(vfs, db => {
    const ids = seed(db);
    for (const id of range(31, 50)) {
      insertIds(db, [id]);
      if (id === 55) db.checkpoint();
    }
    return [...ids, ...range(31, 50)];
  });
  replayAll(vfs, snap, committed);
});

test('a log tail cut at several offsets recovers to the last complete commit', () => {
  const vfs = createFaultVfs();
  const inflight = range(100, 10);
  const { snap, value: committed } = failedCommit(vfs, inflight);
  const count = replayAll(vfs, snap, committed, inflight, plan => !plan.tearLastWrite?.corruptTail512);
  assert.ok(count >= 2);
});

test('a log tail with its last 512 bytes XOR-damaged recovers to the last complete commit', () => {
  const vfs = createFaultVfs();
  const inflight = range(100, 10);
  const { snap, value: committed } = failedCommit(vfs, inflight);
  const count = replayAll(vfs, snap, committed, inflight, plan => plan.tearLastWrite?.corruptTail512 === true);
  assert.ok(count >= 1);
});

test('a database recovered from a torn tail accepts commits and survives the next crash', () => {
  const vfs = createFaultVfs();
  const inflight = range(100, 10);
  const { snap, value: committed } = failedCommit(vfs, inflight);
  const n = snap.unsynced.length;
  const len = snap.unsynced.filter(write => write.name !== null).at(-1)?.bytes.length ?? 0;
  replay(vfs, snap, { keepUnsyncedPrefix: n, tearLastWrite: { keepBytes: Math.max(0, len - 300), corruptTail512: true } });
  const survived = verifyRecovered(vfs, committed, inflight) ? inflight : [];
  const next = runThenCrash(vfs, db => {
    insertIds(db, range(200, 5));
    db.exec('DELETE FROM t WHERE id = 2');
  });
  replay(vfs, next.snap, { keepUnsyncedPrefix: 0 });
  verifyRecovered(vfs, [...committed.filter(id => id !== 2), ...survived, ...range(200, 5)]);
});

function checkpointFault(fault) {
  const vfs = createFaultVfs();
  let threw = false;
  const { snap, value: committed } = runThenCrash(vfs, db => {
    const ids = seed(db);
    vfs.injectFault(fault);
    try {
      db.checkpoint();
    } catch (error) {
      assert.ok(ioError(error), `checkpoint failed with ${error.code}`);
      threw = true;
    }
    vfs.clearFaults();
    assert.deepEqual(rowsOf(db), expectRows(ids));
    return ids;
  });
  replayAll(vfs, snap, committed);
  return threw;
}

test('checkpoint interrupted by EIO restarts intact', () => {
  const results = [0, 1, 3].map(afterCalls => checkpointFault({ onOp: 'write', afterCalls, code: 'EIO' }));
  assert.equal(results[0], true, 'the first checkpoint write must fail');
});

test('checkpoint interrupted by ENOSPC or a failed sync restarts intact', () => {
  const writes = [0, 2].map(afterCalls => checkpointFault({ onOp: 'write', afterCalls, code: 'ENOSPC' }));
  const syncs = [0, 1].map(afterCalls => checkpointFault({ onOp: 'sync', afterCalls, code: 'EIO' }));
  assert.equal(writes[0], true, 'the first checkpoint write must fail');
  assert.ok(syncs.some(Boolean), 'a checkpoint sync must fail');
});

function vacuumFault(fault) {
  const vfs = createFaultVfs();
  let threw = false;
  const { snap, value: committed } = runThenCrash(vfs, db => {
    const ids = [...seed(db), ...range(100, 40)];
    insertIds(db, range(100, 40));
    db.exec('DELETE FROM t WHERE id % 2 = 0');
    db.checkpoint();
    vfs.injectFault(fault);
    try {
      db.vacuum();
    } catch (error) {
      assert.ok(ioError(error), `vacuum failed with ${error.code}`);
      threw = true;
    }
    vfs.clearFaults();
    return ids.filter(id => id % 2 === 1);
  });
  replayAll(vfs, snap, committed);
  return threw;
}

test('vacuum interrupted at a rename restarts intact', () => {
  vacuumFault({ onOp: 'rename', code: 'EIO' });
  vacuumFault({ onOp: 'syncDir', code: 'EIO' });
});

test('vacuum interrupted at a write restarts intact', () => {
  const results = [0, 2, 8].map(afterCalls => vacuumFault({ onOp: 'write', afterCalls, code: 'ENOSPC' }));
  assert.equal(results[0], true, 'the first vacuum write must fail');
});

test('vacuum interrupted at a sync restarts intact', () => {
  const results = [0, 1, 2].map(afterCalls => vacuumFault({ onOp: 'sync', afterCalls, code: 'EIO' }));
  assert.equal(results[0], true, 'the first vacuum sync must fail');
});

function commitFault(fault, failures = 1) {
  const vfs = createFaultVfs();
  const committed = withDb(vfs, db => {
    const ids = seed(db);
    for (let i = 0; i < failures; i += 1) {
      vfs.injectFault(fault);
      assert.throws(() => insertIds(db, range(100, 5)), ioError);
      vfs.clearFaults();
    }
    assert.deepEqual(rowsOf(db), expectRows(ids));
    insertIds(db, [105, 106]);
    db.exec('UPDATE t SET v = ? WHERE id = 1', [payload(1)]);
    assert.deepEqual(rowsOf(db), expectRows([...ids, 105, 106]));
    return [...ids, 105, 106];
  });
  verifyRecovered(vfs, committed);
}

test('ENOSPC during a commit raises IO_ERROR and later commits still work', () => {
  commitFault({ onOp: 'write', code: 'ENOSPC' });
  commitFault({ onOp: 'write', code: 'ENOSPC' }, 3);
});

test('EIO during a commit sync raises IO_ERROR and later commits still work', () => {
  commitFault({ onOp: 'sync', code: 'EIO' });
  commitFault({ onOp: 'write', code: 'EIO' });
});

// Builds a checkpointed multi-page database, closes it and flips one byte of the largest file.
function flipAndDetect(pickOffset) {
  const vfs = createFaultVfs();
  withDb(vfs, db => {
    seed(db);
    for (let i = 0; i < 6; i += 1) insertIds(db, range(100 + i * 10, 10));
    db.checkpoint();
  });
  const name = vfs.largestFile();
  const size = vfs.staged.get(name).length;
  const offset = pickOffset(size);
  assert.ok(offset < size, `offset ${offset} lies inside ${size} bytes`);
  vfs.corruptByte(name, offset);
  let db = null;
  try {
    db = open(vfs);
    if (db.integrityCheck().ok === false) return;
    db.exec('SELECT id, v FROM t ORDER BY id');
    db.exec('SELECT COUNT(*), MAX(v) FROM t');
    assert.fail(`a flipped byte at ${offset} of ${name} went unnoticed`);
  } catch (error) {
    if (!isCode('CORRUPTION_ERROR')(error)) throw error;
  } finally {
    if (db) abandon(db);
  }
}

test('a flipped byte near the start of the data file is detected', () => {
  flipAndDetect(() => 100);
});

test('flipped bytes in the middle of data pages are detected', () => {
  flipAndDetect(() => 5000);
  flipAndDetect(() => 4096 * 2 + 2048);
  flipAndDetect(size => Math.floor(size / 4096 / 2) * 4096 + 1500);
});

test('ten rounds of commit and crash keep every committed row', () => {
  const vfs = createFaultVfs();
  withDb(vfs, db => db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)'));
  const committed = [];
  for (let round = 0; round < 10; round += 1) {
    const { snap } = runThenCrash(vfs, db => {
      assert.deepEqual(rowsOf(db), expectRows(committed), `round ${round} start`);
      const ids = range(1000 + round * 10, 4);
      insertIds(db, ids);
      committed.push(...ids);
      if (round % 3 === 0) db.checkpoint();
      db.begin().exec('INSERT INTO t (id, v) VALUES (?, ?)', [5000 + round, payload(5000 + round)]);
    });
    replay(vfs, snap, { keepUnsyncedPrefix: round % 2 === 0 ? 0 : snap.unsynced.length });
  }
  verifyRecovered(vfs, committed);
});

test('closing releases every file descriptor', () => {
  const vfs = createFaultVfs();
  withDb(vfs, db => {
    seed(db);
    db.checkpoint();
    db.exec('DELETE FROM t WHERE id > 20');
    db.vacuum();
    vfs.injectFault({ onOp: 'write', code: 'ENOSPC' });
    assert.throws(() => insertIds(db, [99]), ioError);
    vfs.clearFaults();
  });
  assert.equal(vfs.openFdCount(), 0);
  for (let i = 0; i < 3; i += 1) {
    withDb(vfs, db => assert.deepEqual(rowsOf(db), expectRows(range(1, 20))));
    assert.equal(vfs.openFdCount(), 0);
  }
});

test('a large multi-page commit through SQL COMMIT is all or nothing at every crash point', () => {
  const vfs = createFaultVfs();
  const inflight = range(100, 60);
  let snap = null;
  const { value: committed } = runThenCrash(vfs, db => {
    const ids = seed(db);
    db.exec('BEGIN');
    insertIds(db, inflight);
    vfs.injectFault({ onOp: 'sync', code: 'EIO' });
    assert.throws(() => db.exec('COMMIT'), ioError);
    vfs.clearFaults();
    snap = vfs.lastFaultSnapshot();
    assert.ok(snap && snap.unsynced.length > 0);
    return ids;
  });
  const n = snap.unsynced.length;
  const step = Math.max(1, Math.floor(n / 12));
  for (let keepUnsyncedPrefix = 0; keepUnsyncedPrefix <= n; keepUnsyncedPrefix += step) {
    replay(vfs, snap, { keepUnsyncedPrefix });
    const present = verifyRecovered(vfs, committed, inflight, `prefix ${keepUnsyncedPrefix}`);
    if (keepUnsyncedPrefix === 0) assert.equal(present, false);
  }
  replayAll(vfs, snap, committed, inflight);
});
