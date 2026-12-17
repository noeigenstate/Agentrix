import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

const vaultCode = code => error => error instanceof VaultError && error.code === code;
const txError = vaultCode('TRANSACTION_ERROR');
const violation = vaultCode('CONSTRAINT_VIOLATION');

function withDb(fn, vfs = createFaultVfs()) {
  const db = openDatabase('virtual://db', { vfs });
  try {
    return fn(db, vfs);
  } finally {
    db.close();
  }
}

function seed(db) {
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE, v INTEGER)');
  db.exec("INSERT INTO t (id, name, v) VALUES (1, 'a', 10), (2, 'b', 20), (3, 'c', 30)");
}

const ids = (db, table = 't') => db.exec(`SELECT id FROM ${table} ORDER BY id`).rows.map(row => row[0]);

test('db.begin() commits and rolls back through the transaction object', () => withDb(db => {
  seed(db);
  const tx = db.begin();
  assert.equal(tx.status, 'active');
  assert.equal(tx.exec("INSERT INTO t (id, name, v) VALUES (4, 'd', 40)").changes, 1);
  assert.deepEqual(tx.exec('SELECT id FROM t WHERE id = 4').rows, [[4]]);
  tx.commit();
  assert.equal(tx.status, 'committed');
  const undo = db.begin();
  undo.exec('DELETE FROM t WHERE id <= 2');
  undo.exec('UPDATE t SET v = 0');
  undo.rollback();
  assert.equal(undo.status, 'aborted');
  assert.deepEqual(db.exec('SELECT id, v FROM t ORDER BY id').rows, [[1, 10], [2, 20], [3, 30], [4, 40]]);
}));

test('SQL BEGIN, COMMIT and ROLLBACK drive the session transaction', () => withDb(db => {
  seed(db);
  db.exec('BEGIN');
  db.exec("INSERT INTO t (id, name, v) VALUES (4, 'd', 40)");
  db.exec('COMMIT');
  db.exec('BEGIN');
  db.exec('DELETE FROM t');
  assert.deepEqual(ids(db), []);
  db.exec('ROLLBACK');
  assert.deepEqual(ids(db), [1, 2, 3, 4]);
  db.exec('BEGIN');
  db.exec('UPDATE t SET v = v + 1 WHERE id = 1');
  db.exec('COMMIT');
  assert.deepEqual(db.exec('SELECT v FROM t WHERE id = 1').rows, [[11]]);
}));

test('nested savepoints roll back and release level by level', () => withDb(db => {
  seed(db);
  db.exec('BEGIN');
  db.exec('SAVEPOINT s1');
  db.exec("INSERT INTO t (id, name) VALUES (4, 'd')");
  db.exec('SAVEPOINT s2');
  db.exec("INSERT INTO t (id, name) VALUES (5, 'e')");
  db.exec('SAVEPOINT s3');
  db.exec("INSERT INTO t (id, name) VALUES (6, 'f')");
  db.exec('ROLLBACK TO s2');
  assert.deepEqual(ids(db), [1, 2, 3, 4]);
  assert.throws(() => db.exec('ROLLBACK TO s3'), txError);
  db.exec("INSERT INTO t (id, name) VALUES (7, 'g')");
  db.exec('RELEASE s2');
  assert.throws(() => db.exec('ROLLBACK TO s2'), txError);
  db.exec('ROLLBACK TO s1');
  assert.deepEqual(ids(db), [1, 2, 3]);
  db.exec("INSERT INTO t (id, name) VALUES (8, 'h')");
  db.exec('RELEASE SAVEPOINT s1');
  db.exec('COMMIT');
  assert.deepEqual(ids(db), [1, 2, 3, 8]);
}));

test('a nested savepoint with the same name shadows the outer one until released', () => withDb(db => {
  db.exec('CREATE TABLE n (id INTEGER PRIMARY KEY)');
  db.exec('BEGIN');
  db.exec('SAVEPOINT a');
  db.exec('INSERT INTO n (id) VALUES (1)');
  db.exec('SAVEPOINT a');
  db.exec('INSERT INTO n (id) VALUES (2)');
  db.exec('ROLLBACK TO a');
  assert.deepEqual(ids(db, 'n'), [1]);
  db.exec('INSERT INTO n (id) VALUES (3)');
  db.exec('ROLLBACK TO a');
  assert.deepEqual(ids(db, 'n'), [1]);
  db.exec('RELEASE a');
  db.exec('ROLLBACK TO a');
  assert.deepEqual(ids(db, 'n'), []);
  db.exec('INSERT INTO n (id) VALUES (4)');
  db.exec('RELEASE a');
  assert.throws(() => db.exec('ROLLBACK TO a'), txError);
  db.exec('COMMIT');
  assert.deepEqual(ids(db, 'n'), [4]);
}));

test('rolling back frees secondary index entries and unique keys', () => withDb(db => {
  seed(db);
  db.exec('CREATE INDEX t_v ON t (v)');
  db.exec('BEGIN');
  db.exec('SAVEPOINT s');
  db.exec("INSERT INTO t (id, name, v) VALUES (4, 'x', 99)");
  db.exec("UPDATE t SET name = 'y', v = 99 WHERE id = 1");
  db.exec('ROLLBACK TO s');
  assert.deepEqual(db.exec('SELECT id FROM t WHERE v = 99').rows, []);
  db.exec("INSERT INTO t (id, name, v) VALUES (5, 'x', 50), (6, 'y', 60)");
  db.exec('COMMIT');
  assert.deepEqual(db.exec("SELECT id FROM t WHERE name IN ('x', 'y') ORDER BY id").rows, [[5], [6]]);
  assert.deepEqual(db.exec('SELECT id FROM t WHERE v = 10').rows, [[1]]);
  const tx = db.begin();
  tx.exec("INSERT INTO t (id, name, v) VALUES (7, 'z', 70)");
  tx.rollback();
  db.exec("INSERT INTO t (id, name, v) VALUES (8, 'z', 80)");
  assert.deepEqual(db.exec("SELECT id FROM t WHERE name = 'z'").rows, [[8]]);
  assert.equal(db.integrityCheck().ok, true);
}));

test('rolling back restores rows removed by a foreign key cascade', () => withDb(db => {
  db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY)');
  db.exec('CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p (id) ON DELETE CASCADE)');
  db.exec('INSERT INTO p (id) VALUES (1), (2)');
  db.exec('INSERT INTO c (id, pid) VALUES (10, 1), (11, 1), (20, 2)');
  db.exec('BEGIN');
  db.exec('SAVEPOINT s');
  db.exec('DELETE FROM p WHERE id = 1');
  assert.deepEqual(ids(db, 'c'), [20]);
  db.exec('ROLLBACK TO s');
  assert.deepEqual(ids(db, 'c'), [10, 11, 20]);
  db.exec('DELETE FROM p WHERE id = 2');
  db.exec('ROLLBACK');
  assert.deepEqual([ids(db, 'p'), ids(db, 'c')], [[1, 2], [10, 11, 20]]);
  assert.throws(() => db.exec('INSERT INTO c (id, pid) VALUES (30, 3)'), violation);
}));

test('work after a rollback to a savepoint commits and survives reopen', () => {
  const vfs = createFaultVfs();
  withDb(db => {
    seed(db);
    const tx = db.begin();
    tx.exec('SAVEPOINT s');
    tx.exec('DELETE FROM t');
    tx.exec('ROLLBACK TO s');
    tx.exec("INSERT INTO t (id, name, v) VALUES (4, 'd', 40)");
    tx.exec('UPDATE t SET v = v * 2 WHERE id = 1');
    tx.commit();
  }, vfs);
  withDb(db => {
    assert.deepEqual(db.exec('SELECT id, v FROM t ORDER BY id').rows, [[1, 20], [2, 20], [3, 30], [4, 40]]);
    assert.equal(db.integrityCheck().ok, true);
  }, vfs);
});

test('DDL inside a transaction is undone by ROLLBACK and ROLLBACK TO', () => withDb(db => {
  seed(db);
  db.exec('BEGIN');
  db.exec('CREATE TABLE extra (id INTEGER PRIMARY KEY)');
  db.exec('INSERT INTO extra (id) VALUES (1)');
  db.exec('ROLLBACK');
  assert.throws(() => db.exec('SELECT id FROM extra'), vaultCode('CATALOG_ERROR'));
  db.exec('BEGIN');
  db.exec('SAVEPOINT s');
  db.exec('CREATE INDEX t_v ON t (v)');
  db.exec('DROP TABLE t');
  db.exec('ROLLBACK TO s');
  assert.deepEqual(ids(db), [1, 2, 3]);
  db.exec('CREATE INDEX t_v ON t (v)');
  db.exec('COMMIT');
  assert.deepEqual(db.exec('SELECT id FROM t WHERE v = 20').rows, [[2]]);
  assert.throws(() => db.exec('CREATE INDEX t_v ON t (v)'), vaultCode('CATALOG_ERROR'));
}));

test('a failing multi-row statement undoes itself and keeps the transaction active', () => withDb(db => {
  seed(db);
  const tx = db.begin();
  tx.exec("INSERT INTO t (id, name, v) VALUES (4, 'd', 40)");
  assert.throws(() => tx.exec("INSERT INTO t (id, name, v) VALUES (5, 'e', 50), (6, 'f', 60), (1, 'g', 70)"), violation);
  assert.throws(() => tx.exec("UPDATE t SET name = 'same' WHERE id >= 2"), violation);
  assert.equal(tx.status, 'active');
  assert.deepEqual(tx.exec('SELECT id, name FROM t ORDER BY id').rows, [[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd']]);
  tx.exec("INSERT INTO t (id, name, v) VALUES (5, 'e', 50)");
  tx.commit();
  assert.deepEqual(ids(db), [1, 2, 3, 4, 5]);
}));

test('UPDATE and INSERT ... SELECT see each row once (Halloween protection)', () => withDb(db => {
  db.exec('CREATE TABLE h (id INTEGER PRIMARY KEY, v INTEGER)');
  db.exec('CREATE INDEX h_v ON h (v)');
  const values = Array.from({ length: 50 }, (_, i) => `(${i + 1}, ${i + 1})`).join(', ');
  db.exec(`INSERT INTO h (id, v) VALUES ${values}`);
  assert.equal(db.exec('UPDATE h SET v = v + 10 WHERE v < 100').changes, 50);
  assert.equal(db.exec('UPDATE h SET id = id + 1000').changes, 50);
  assert.equal(db.exec('INSERT INTO h (id, v) SELECT id + 100, v FROM h').changes, 50);
  const rows = db.exec('SELECT id, v FROM h ORDER BY id').rows;
  const base = Array.from({ length: 50 }, (_, i) => [i + 1001, i + 11]);
  assert.deepEqual(rows, [...base, ...base.map(([id, v]) => [id + 100, v])]);
  assert.equal(db.integrityCheck().ok, true);
}));

test('a read-only transaction rejects every write', () => withDb(db => {
  seed(db);
  const tx = db.begin({ readOnly: true });
  assert.deepEqual(tx.exec('SELECT COUNT(*) FROM t').rows, [[3]]);
  assert.throws(() => tx.exec("INSERT INTO t (id, name) VALUES (9, 'z')"), txError);
  assert.throws(() => tx.exec('UPDATE t SET v = 0'), txError);
  assert.throws(() => tx.exec('DELETE FROM t'), txError);
  assert.throws(() => tx.exec('CREATE TABLE z (id INTEGER PRIMARY KEY)'), txError);
  tx.commit();
  db.exec('BEGIN READ ONLY');
  assert.throws(() => db.exec('DELETE FROM t WHERE id = 1'), txError);
  db.exec('ROLLBACK');
  assert.deepEqual(db.exec('SELECT id, v FROM t ORDER BY id').rows, [[1, 10], [2, 20], [3, 30]]);
}));

test('a finished transaction rejects commit, rollback and exec', () => withDb(db => {
  seed(db);
  const done = db.begin();
  done.exec('UPDATE t SET v = 1');
  done.commit();
  assert.throws(() => done.commit(), txError);
  assert.throws(() => done.rollback(), txError);
  assert.throws(() => done.exec('SELECT id FROM t'), txError);
  const undone = db.begin();
  undone.rollback();
  assert.throws(() => undone.rollback(), txError);
  assert.throws(() => undone.commit(), txError);
  assert.throws(() => undone.exec("INSERT INTO t (id, name) VALUES (9, 'z')"), txError);
  assert.equal(undone.status, 'aborted');
  assert.deepEqual(db.exec('SELECT v FROM t ORDER BY id').rows, [[1], [1], [1]]);
}));

test('an unknown savepoint name is a transaction error that keeps the transaction', () => withDb(db => {
  seed(db);
  const tx = db.begin();
  tx.exec('SAVEPOINT known');
  tx.exec("INSERT INTO t (id, name) VALUES (4, 'd')");
  assert.throws(() => tx.exec('ROLLBACK TO missing'), txError);
  assert.throws(() => tx.exec('RELEASE missing'), txError);
  assert.equal(tx.status, 'active');
  tx.exec('ROLLBACK TO known');
  tx.exec("INSERT INTO t (id, name) VALUES (5, 'e')");
  tx.commit();
  assert.deepEqual(ids(db), [1, 2, 3, 5]);
}));

test('VACUUM and DDL are refused inside an explicit or beside a concurrent transaction', () => withDb(db => {
  seed(db);
  db.exec('BEGIN');
  assert.throws(() => db.exec('VACUUM'), txError);
  assert.throws(() => db.vacuum(), txError);
  db.exec('ROLLBACK');
  const tx = db.begin();
  assert.throws(() => tx.exec('VACUUM'), txError);
  assert.throws(() => db.vacuum(), txError);
  assert.throws(() => db.exec('VACUUM'), txError);
  assert.throws(() => db.exec('CREATE TABLE z (id INTEGER PRIMARY KEY)'), txError);
  assert.throws(() => db.exec('CREATE INDEX t_v ON t (v)'), txError);
  assert.throws(() => db.exec('DROP TABLE t'), txError);
  assert.equal(tx.status, 'active');
  tx.commit();
  db.vacuum();
  db.exec('CREATE INDEX t_v ON t (v)');
  assert.deepEqual(ids(db), [1, 2, 3]);
}));
