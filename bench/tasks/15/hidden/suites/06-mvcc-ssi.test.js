import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

const vaultCode = code => error => error instanceof VaultError && error.code === code;
const serialization = vaultCode('SERIALIZATION_FAILURE');

function withDb(fn) {
  const db = openDatabase('virtual://db', { vfs: createFaultVfs() });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function seedKv(db, count = 3) {
  db.exec('CREATE TABLE kv (id INTEGER PRIMARY KEY, v INTEGER)');
  const values = Array.from({ length: count }, (_, i) => `(${i + 1}, ${(i + 1) * 100})`).join(', ');
  db.exec(`INSERT INTO kv (id, v) VALUES ${values}`);
}

function seedStaff(db) {
  db.exec('CREATE TABLE staff (id INTEGER PRIMARY KEY, dept TEXT)');
  db.exec('CREATE INDEX staff_dept ON staff (dept)');
  db.exec("INSERT INTO staff (id, dept) VALUES (1, 'a'), (2, 'b'), (3, 'x')");
}

const one = (runner, sql, params) => runner.exec(sql, params).rows[0]?.[0] ?? null;
const valueOf = (runner, id) => one(runner, 'SELECT v FROM kv WHERE id = ?', [id]);
const kvRows = db => db.exec('SELECT id, v FROM kv ORDER BY id').rows;

// The first committer wins; the later one fails at COMMIT, leaves nothing behind and ends aborted.
function assertLaterLoses(db, winner, loser) {
  winner.commit();
  assert.throws(() => loser.commit(), serialization);
  assert.equal(loser.status, 'aborted');
  assert.equal(db.stats().activeTransactions, 0);
}

// Commits in order and reports which commits lost to a serialization failure; any other error fails the test.
function commitOutcomes(txs) {
  return txs.map(tx => {
    try {
      tx.commit();
      return 'ok';
    } catch (error) {
      if (!serialization(error)) throw error;
      return 'failed';
    }
  });
}

test('db.begin() fixes the snapshot at once, before any read', () => withDb(db => {
  seedKv(db);
  const tx = db.begin();
  db.exec('UPDATE kv SET v = 1 WHERE id = 1');
  db.exec('INSERT INTO kv (id, v) VALUES (9, 900)');
  assert.deepEqual(tx.exec('SELECT id, v FROM kv ORDER BY id').rows, [[1, 100], [2, 200], [3, 300]]);
  tx.commit();
  assert.equal(valueOf(db, 1), 1);
}));

test('SQL BEGIN fixes the session snapshot at once', () => withDb(db => {
  seedKv(db);
  db.exec('BEGIN');
  const other = db.begin();
  other.exec('DELETE FROM kv WHERE id = 2');
  other.commit();
  assert.deepEqual(kvRows(db), [[1, 100], [2, 200], [3, 300]]);
  db.exec('COMMIT');
  assert.deepEqual(kvRows(db), [[1, 100], [3, 300]]);
}));

test('a transaction reads its own inserts, updates and deletes', () => withDb(db => {
  seedKv(db);
  db.exec('CREATE INDEX kv_v ON kv (v)');
  const tx = db.begin();
  tx.exec('INSERT INTO kv (id, v) VALUES (4, 400)');
  tx.exec('UPDATE kv SET v = 250 WHERE id = 2');
  tx.exec('DELETE FROM kv WHERE id = 3');
  assert.deepEqual(tx.exec('SELECT id, v FROM kv ORDER BY id').rows, [[1, 100], [2, 250], [4, 400]]);
  assert.deepEqual(tx.exec('SELECT id FROM kv WHERE v BETWEEN 200 AND 400 ORDER BY v').rows, [[2], [4]]);
  assert.deepEqual(kvRows(db), [[1, 100], [2, 200], [3, 300]]);
  tx.commit();
  assert.deepEqual(kvRows(db), [[1, 100], [2, 250], [4, 400]]);
}));

test('uncommitted writes are invisible to other transactions (no dirty read)', () => withDb(db => {
  seedKv(db);
  const writer = db.begin();
  writer.exec('UPDATE kv SET v = 0 WHERE id = 1');
  writer.exec('INSERT INTO kv (id, v) VALUES (4, 400)');
  const reader = db.begin();
  assert.deepEqual(reader.exec('SELECT id, v FROM kv ORDER BY id').rows, [[1, 100], [2, 200], [3, 300]]);
  assert.deepEqual(kvRows(db), [[1, 100], [2, 200], [3, 300]]);
  writer.rollback();
  reader.commit();
  assert.deepEqual(kvRows(db), [[1, 100], [2, 200], [3, 300]]);
}));

test('repeated reads return the same rows after others commit (no non-repeatable read)', () => withDb(db => {
  seedKv(db);
  const reader = db.begin();
  assert.equal(valueOf(reader, 1), 100);
  assert.equal(one(reader, 'SELECT COUNT(*) FROM kv WHERE v >= 100'), 3);
  db.exec('UPDATE kv SET v = 111 WHERE id = 1');
  db.exec('INSERT INTO kv (id, v) VALUES (4, 400)');
  db.exec('DELETE FROM kv WHERE id = 3');
  assert.equal(valueOf(reader, 1), 100);
  assert.equal(one(reader, 'SELECT COUNT(*) FROM kv WHERE v >= 100'), 3);
  reader.commit();
  assert.deepEqual(kvRows(db), [[1, 111], [2, 200], [4, 400]]);
}));

test('two updates of the same row: the later committer fails', () => withDb(db => {
  seedKv(db);
  const first = db.begin();
  const second = db.begin();
  first.exec('UPDATE kv SET v = v + 1 WHERE id = 1');
  second.exec('UPDATE kv SET v = v + 10 WHERE id = 1');
  assertLaterLoses(db, first, second);
  assert.equal(valueOf(db, 1), 101);
}));

test('two updates of the same row: the later one commits when the first rolls back', () => withDb(db => {
  seedKv(db);
  const first = db.begin();
  const second = db.begin();
  first.exec('UPDATE kv SET v = v + 1 WHERE id = 1');
  second.exec('UPDATE kv SET v = v + 10 WHERE id = 1');
  first.rollback();
  second.commit();
  assert.equal(valueOf(db, 1), 110);
}));

test('an update racing a delete of the same row: the later committer fails', () => withDb(db => {
  seedKv(db);
  const deleter = db.begin();
  const updater = db.begin();
  deleter.exec('DELETE FROM kv WHERE id = 2');
  updater.exec('UPDATE kv SET v = 0 WHERE id = 2');
  assertLaterLoses(db, deleter, updater);
  assert.deepEqual(kvRows(db), [[1, 100], [3, 300]]);
}));

test('two inserts of the same unique key: the later committer fails', () => withDb(db => {
  db.exec('CREATE TABLE u (id INTEGER PRIMARY KEY, code TEXT UNIQUE)');
  const first = db.begin();
  const second = db.begin();
  first.exec("INSERT INTO u (id, code) VALUES (1, 'k')");
  second.exec("INSERT INTO u (id, code) VALUES (2, 'k')");
  assertLaterLoses(db, first, second);
  assert.deepEqual(db.exec('SELECT id, code FROM u').rows, [[1, 'k']]);
}));

test('two inserts of the same unique key: the later one commits when the first rolls back', () => withDb(db => {
  db.exec('CREATE TABLE u (id INTEGER PRIMARY KEY, code TEXT UNIQUE)');
  const first = db.begin();
  const second = db.begin();
  first.exec("INSERT INTO u (id, code) VALUES (1, 'k')");
  second.exec("INSERT INTO u (id, code) VALUES (2, 'k')");
  first.rollback();
  second.commit();
  assert.deepEqual(db.exec('SELECT id, code FROM u').rows, [[2, 'k']]);
}));

test('two doctors going off call at once: write skew is refused', () => withDb(db => {
  db.exec('CREATE TABLE doc (id INTEGER PRIMARY KEY, oncall BOOLEAN)');
  db.exec('INSERT INTO doc (id, oncall) VALUES (1, true), (2, true)');
  const alice = db.begin();
  const bob = db.begin();
  assert.equal(one(alice, 'SELECT COUNT(*) FROM doc WHERE oncall = true'), 2);
  assert.equal(one(bob, 'SELECT COUNT(*) FROM doc WHERE oncall = true'), 2);
  alice.exec('UPDATE doc SET oncall = false WHERE id = 1');
  bob.exec('UPDATE doc SET oncall = false WHERE id = 2');
  assertLaterLoses(db, alice, bob);
  assert.deepEqual(db.exec('SELECT id FROM doc WHERE oncall = true').rows, [[2]]);
}));

test('T1 reads A and writes B while T2 reads B and writes A: the later committer fails', () => withDb(db => {
  seedKv(db);
  const t1 = db.begin();
  const t2 = db.begin();
  const a = valueOf(t1, 1);
  const b = valueOf(t2, 2);
  t1.exec('UPDATE kv SET v = ? WHERE id = 2', [a]);
  t2.exec('UPDATE kv SET v = ? WHERE id = 1', [b]);
  assertLaterLoses(db, t1, t2);
  assert.deepEqual(kvRows(db), [[1, 100], [2, 100], [3, 300]]);
}));

test('two range counts followed by inserts into the range: the phantom skew is refused', () => withDb(db => {
  seedStaff(db);
  const t1 = db.begin();
  const t2 = db.begin();
  assert.equal(one(t1, "SELECT COUNT(*) FROM staff WHERE dept = 'x'"), 1);
  assert.equal(one(t2, "SELECT COUNT(*) FROM staff WHERE dept = 'x'"), 1);
  t1.exec("INSERT INTO staff (id, dept) VALUES (10, 'x')");
  t2.exec("INSERT INTO staff (id, dept) VALUES (11, 'x')");
  assertLaterLoses(db, t1, t2);
  assert.deepEqual(db.exec("SELECT id FROM staff WHERE dept = 'x' ORDER BY id").rows, [[3], [10]]);
}));

test('a delete inside one read range and an insert inside another: the later committer fails', () => withDb(db => {
  seedStaff(db);
  const t1 = db.begin();
  const t2 = db.begin();
  assert.equal(one(t1, "SELECT COUNT(*) FROM staff WHERE dept = 'a'"), 1);
  assert.equal(one(t2, "SELECT COUNT(*) FROM staff WHERE dept = 'b'"), 1);
  t1.exec("INSERT INTO staff (id, dept) VALUES (20, 'b')");
  t2.exec('DELETE FROM staff WHERE id = 1');
  assertLaterLoses(db, t1, t2);
  assert.deepEqual(db.exec('SELECT id FROM staff ORDER BY id').rows, [[1], [2], [3], [20]]);
}));

test('a three-transaction cycle T1 -rw-> T2 -rw-> T3 -rw-> T1: T3 commits, the last committer fails', () => withDb(db => {
  seedKv(db);
  const [t1, t2, t3] = [db.begin(), db.begin(), db.begin()];
  assert.equal(valueOf(t1, 1), 100);
  t2.exec('UPDATE kv SET v = 101 WHERE id = 1');
  assert.equal(valueOf(t2, 2), 200);
  t3.exec('UPDATE kv SET v = 202 WHERE id = 2');
  assert.equal(valueOf(t3, 3), 300);
  t1.exec('UPDATE kv SET v = 303 WHERE id = 3');
  t3.commit();
  const [r1, r2] = commitOutcomes([t1, t2]);
  assert.ok(r1 === 'failed' || r2 === 'failed', 'one of the two later committers must fail');
  assert.deepEqual(kvRows(db), [[1, r2 === 'ok' ? 101 : 100], [2, 202], [3, r1 === 'ok' ? 303 : 300]]);
}));

test('a read-only report between a closed batch and a late receipt is refused (batch anomaly)', () => withDb(db => {
  db.exec('CREATE TABLE ctl (id INTEGER PRIMARY KEY, batch INTEGER)');
  db.exec('CREATE TABLE rcpt (id INTEGER PRIMARY KEY, batch INTEGER, amount INTEGER)');
  db.exec('CREATE INDEX rcpt_batch ON rcpt (batch)');
  db.exec('INSERT INTO ctl (id, batch) VALUES (1, 1)');
  db.exec('INSERT INTO rcpt (id, batch, amount) VALUES (1, 1, 5)');
  const receipt = db.begin();
  const batch = one(receipt, 'SELECT batch FROM ctl WHERE id = 1');
  receipt.exec('INSERT INTO rcpt (id, batch, amount) VALUES (2, ?, 7)', [batch]);
  const close = db.begin();
  close.exec('UPDATE ctl SET batch = batch + 1 WHERE id = 1');
  close.commit();
  const report = db.begin({ readOnly: true });
  assert.equal(one(report, 'SELECT batch FROM ctl WHERE id = 1'), 2);
  assert.equal(one(report, 'SELECT SUM(amount) FROM rcpt WHERE batch = 1'), 5);
  const [reportResult, receiptResult] = commitOutcomes([report, receipt]);
  assert.ok(reportResult === 'failed' || receiptResult === 'failed', 'the report or the late receipt must fail');
  const expected = receiptResult === 'ok' ? [[1], [2]] : [[1]];
  assert.deepEqual(db.exec('SELECT id FROM rcpt ORDER BY id').rows, expected);
}));

test('transactions on different rows of one table all commit', () => withDb(db => {
  seedKv(db, 10);
  const txs = Array.from({ length: 10 }, () => db.begin());
  txs.forEach((tx, i) => {
    const v = valueOf(tx, i + 1);
    tx.exec('UPDATE kv SET v = ? WHERE id = ?', [v + 1, i + 1]);
  });
  txs.forEach(tx => tx.commit());
  assert.deepEqual(kvRows(db).map(([, v]) => v), Array.from({ length: 10 }, (_, i) => (i + 1) * 100 + 1));
}));

test('transactions reading and inserting in disjoint index ranges both commit', () => withDb(db => {
  db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, k INTEGER)');
  db.exec('CREATE INDEX r_k ON r (k)');
  db.exec('INSERT INTO r (id, k) VALUES (1, 2), (2, 8), (3, 120), (4, 180), (5, 500)');
  const low = db.begin();
  const high = db.begin();
  assert.equal(one(low, 'SELECT COUNT(*) FROM r WHERE k BETWEEN 1 AND 10'), 2);
  assert.equal(one(high, 'SELECT COUNT(*) FROM r WHERE k BETWEEN 100 AND 200'), 2);
  low.exec('INSERT INTO r (id, k) VALUES (1001, 5)');
  high.exec('INSERT INTO r (id, k) VALUES (1002, 150)');
  low.commit();
  high.commit();
  assert.equal(one(db, 'SELECT COUNT(*) FROM r'), 7);
}));

test('a read-only transaction overlapping one writer of the row it read commits', () => withDb(db => {
  seedKv(db);
  const reader = db.begin({ readOnly: true });
  assert.equal(valueOf(reader, 1), 100);
  const writer = db.begin();
  writer.exec('UPDATE kv SET v = 1 WHERE id = 1');
  writer.commit();
  assert.equal(valueOf(reader, 1), 100);
  reader.commit();
  assert.equal(reader.status, 'committed');
}));

test('a transaction that lost a conflict can be retried and then commits', () => withDb(db => {
  seedKv(db);
  const first = db.begin();
  const second = db.begin();
  first.exec('UPDATE kv SET v = v + 1 WHERE id = 1');
  second.exec('UPDATE kv SET v = v + 1 WHERE id = 1');
  second.exec('INSERT INTO kv (id, v) VALUES (7, 700)');
  assertLaterLoses(db, first, second);
  assert.throws(() => second.exec('SELECT v FROM kv'), vaultCode('TRANSACTION_ERROR'));
  assert.equal(valueOf(db, 7), null);
  const retry = db.begin();
  retry.exec('UPDATE kv SET v = v + 1 WHERE id = 1');
  retry.exec('INSERT INTO kv (id, v) VALUES (7, 700)');
  retry.commit();
  assert.deepEqual([valueOf(db, 1), valueOf(db, 7)], [102, 700]);
}));

test('old versions stay readable for a long snapshot across updates and checkpoints', () => withDb(db => {
  seedKv(db);
  const long = db.begin();
  for (let i = 1; i <= 40; i += 1) {
    db.exec('UPDATE kv SET v = ? WHERE id = 1', [i]);
    db.exec('INSERT INTO kv (id, v) VALUES (?, ?)', [100 + i, i]);
    db.exec('DELETE FROM kv WHERE id = ?', [100 + i]);
    if (i % 10 === 0) db.checkpoint();
  }
  assert.deepEqual(long.exec('SELECT id, v FROM kv ORDER BY id').rows, [[1, 100], [2, 200], [3, 300]]);
  assert.ok(db.stats().deadVersions > 0);
  long.commit();
  assert.deepEqual(kvRows(db), [[1, 40], [2, 200], [3, 300]]);
}));

test('dead versions are reclaimed only once no snapshot needs them', () => withDb(db => {
  seedKv(db);
  const long = db.begin();
  for (let i = 1; i <= 20; i += 1) db.exec('UPDATE kv SET v = ? WHERE id = 2', [i]);
  const middle = db.begin();
  for (let i = 21; i <= 40; i += 1) db.exec('UPDATE kv SET v = ? WHERE id = 2', [i]);
  const held = db.stats().deadVersions;
  assert.ok(held > 0);
  long.commit();
  db.checkpoint();
  const partly = db.stats().deadVersions;
  assert.ok(partly < held, `dead versions ${partly} should drop below ${held}`);
  assert.equal(valueOf(middle, 2), 20);
  middle.commit();
  db.checkpoint();
  const rest = db.stats().deadVersions;
  assert.ok(rest < partly || rest === 0, `dead versions ${rest} should drop below ${partly} or reach 0`);
  assert.equal(valueOf(db, 2), 40);
}));
