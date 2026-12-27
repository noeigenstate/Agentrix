import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, VaultError } from '../src/index.js';
import { MemVfs } from './mem-vfs.js';

// Stricter acceptance for vaultdb. Every test names the section (§) of docs/SPEC.md it is taken from.

const MAX = 9007199254740991;
const open = (vfs, options = {}) => openDatabase('virtual://db', { vfs, ...options });

function using(vfs, body, options) {
  const db = open(vfs, options);
  try { return body(db); } finally { db.close(); }
}

const dbTest = (name, body, options) => test(name, () => using(new MemVfs(), body, options));
const rows = (db, sql, params) => db.exec(sql, params).rows;
const column = (db, sql, params) => rows(db, sql, params).map(row => row[0]);

function fails(code, run, label = '') {
  assert.throws(run, error => {
    assert.ok(error instanceof VaultError, `expected VaultError ${code} ${label}, got ${error}`);
    assert.equal(error.code, code, `${label} ${error.message}`);
    return true;
  });
}

// ---- Statements, results and parameters ------------------------------------------------------------------------------

dbTest('§1 execMany parses the whole script first, then keeps what committed before a failing statement', db => {
  fails('SYNTAX_ERROR', () => db.execMany('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1); SELEC 1'));
  fails('CATALOG_ERROR', () => db.exec('SELECT * FROM t'));
  fails('CONSTRAINT_VIOLATION', () => db.execMany(
    'CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1); INSERT INTO t VALUES (2), (1); INSERT INTO t VALUES (3)'));
  assert.deepEqual(rows(db, 'SELECT id FROM t ORDER BY id'), [[1]]);
});

dbTest('§1 changes and lastInsertRowid count direct rows only: skipped, updated-on-conflict and cascaded rows differ', db => {
  db.execMany(`CREATE TABLE p (id INTEGER PRIMARY KEY, n INTEGER);
    CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p ON DELETE CASCADE);`);
  const insert = db.exec('INSERT INTO p VALUES (7, 0), (3, 0)');
  assert.deepEqual(insert, { columns: [], rows: [], changes: 2, lastInsertRowid: 3 });
  const skipped = db.exec('INSERT INTO p VALUES (7, 1), (9, 1) ON CONFLICT (id) DO NOTHING');
  assert.deepEqual([skipped.changes, skipped.lastInsertRowid], [1, 9]);
  const updated = db.exec('INSERT INTO p VALUES (7, 1), (9, 1) ON CONFLICT (id) DO UPDATE SET n = excluded.n WHERE p.id = 7');
  assert.deepEqual([updated.changes, updated.lastInsertRowid], [1, null]);
  db.exec('INSERT INTO c VALUES (1, 7), (2, 7)');
  assert.equal(db.exec('DELETE FROM p WHERE id = 7').changes, 1);
  assert.deepEqual(rows(db, 'SELECT COUNT(*) FROM c'), [[0]]);
  assert.equal(db.exec('UPDATE p SET n = n').changes, 2);
});

dbTest('§2 parameter container, count and numbering are checked: $n needs exactly its highest index', db => {
  for (const params of [[], [1, 2], 'x', { 0: 1 }, null]) fails('INVALID_ARGUMENT', () => db.exec('SELECT ?', params), JSON.stringify(params));
  assert.deepEqual(rows(db, 'SELECT $3, $1', [1, 2, 3]), [[3, 1]]);
  fails('INVALID_ARGUMENT', () => db.exec('SELECT $3', [3]));
  fails('SYNTAX_ERROR', () => db.exec('SELECT $0', [1]));
  assert.deepEqual(rows(db, "SELECT '?', ? /* ? */", [5]), [['?', 5]]);
});

dbTest('§8 errors are reported by stage: transaction, syntax, catalog, cardinality, type', db => {
  db.exec('CREATE TABLE t (a INTEGER, b TEXT)');
  const readOnly = db.begin({ readOnly: true });
  fails('TRANSACTION_ERROR', () => readOnly.exec('INSERT INTO missing VALUES (1)'), 'read-only before catalog');
  readOnly.rollback();
  fails('TRANSACTION_ERROR', () => readOnly.exec('SELECT ('), 'finished before syntax');
  fails('SYNTAX_ERROR', () => db.exec('SELECT missing FROM'), 'syntax before catalog');
  fails('CATALOG_ERROR', () => db.exec("INSERT INTO t (a, nope) VALUES ('x')"), 'catalog before cardinality');
  fails('CARDINALITY_ERROR', () => db.exec("INSERT INTO t (a, b) VALUES ('x')"), 'cardinality before type');
  fails('TYPE_ERROR', () => db.exec("SELECT 'a' + 1 UNION SELECT 1 / 0"), 'type before run time');
  for (const sql of ['SELECT 1 IN (SELECT 1, 2)', 'SELECT (SELECT 1, 2)', 'WITH c (x, y) AS (SELECT 1) SELECT x FROM c']) {
    fails('CARDINALITY_ERROR', () => db.exec(sql), sql);
  }
});

// ---- Expressions -----------------------------------------------------------------------------------------------------

dbTest('§4 AND and OR evaluate both sides, and NULL does not hide a wrong operand type', db => {
  fails('DIVISION_BY_ZERO', () => db.exec('SELECT FALSE AND 1 / 0 = 1'));
  fails('DIVISION_BY_ZERO', () => db.exec('SELECT TRUE OR 1 / 0 = 1'));
  for (const sql of ["SELECT NULL + 'a'", 'SELECT NULL || 1', 'SELECT NULL AND 1', "SELECT NULL LIKE 1", 'SELECT -TRUE']) {
    fails('TYPE_ERROR', () => db.exec(sql), sql);
  }
  assert.deepEqual(rows(db, 'SELECT CASE NULL WHEN NULL THEN 1 ELSE 2 END, CASE 1 WHEN 1 THEN 5 WHEN 1 / 0 THEN 6 END'), [[2, 5]]);
});

dbTest('§4 LENGTH, LIKE _ and ESCAPE work on code points, and a dangling escape is INVALID_ARGUMENT', db => {
  const face = '\u{1F600}';
  assert.deepEqual(rows(db, 'SELECT LENGTH(?), ? LIKE ?, ? LIKE ?', [`a${face}`, face, '_', face, '__']), [[2, true, false]]);
  assert.deepEqual(rows(db, 'SELECT ? LIKE ? ESCAPE ?', ['100%', `100${face}%`, face]), [[true]]);
  assert.deepEqual(rows(db, "SELECT 'a.c' LIKE 'a.c', 'abc' LIKE 'a.c', ? LIKE 'a%b'", ['a\n\nb']), [[true, false, true]]);
  fails('INVALID_ARGUMENT', () => db.exec("SELECT 'a!' LIKE 'a!' ESCAPE '!'"));
});

dbTest('§2 CAST accepts exactly the listed conversions and tells overflow, bad format and bad type apart', db => {
  assert.deepEqual(rows(db, `SELECT CAST(-2.9 AS INTEGER), CAST('-12' AS INTEGER), CAST('+3' AS REAL), CAST('1.5e2' AS REAL),
    CAST('TrUe' AS BOOLEAN), CAST(0 AS BOOLEAN), CAST(TRUE AS TEXT), CAST(1.5 AS TEXT)`), [[-2, -12, 3, 150, true, false, 'true', '1.5']]);
  for (const text of ['1.0', ' 1', '1x', '', '0x10']) fails('INVALID_ARGUMENT', () => db.exec('SELECT CAST(? AS INTEGER)', [text]), text);
  fails('INVALID_ARGUMENT', () => db.exec('SELECT CAST(2 AS BOOLEAN)'));
  fails('INVALID_ARGUMENT', () => db.exec("SELECT CAST('1e999' AS REAL)"));
  fails('NUMERIC_OVERFLOW', () => db.exec("SELECT CAST('9007199254740992' AS INTEGER)"));
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT CAST(1e300 AS INTEGER)'));
  fails('TYPE_ERROR', () => db.exec('SELECT CAST(TRUE AS REAL)'));
});

// ---- Writes and constraints ------------------------------------------------------------------------------------------

dbTest('§5 ON CONFLICT covers only its own target, and the updated row must still satisfy every constraint', db => {
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, n INTEGER CHECK (n < 10), UNIQUE (a, b))');
  db.exec('INSERT INTO t VALUES (1, 1, 1, 1), (2, 2, 2, 2)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO t VALUES (1, 9, 9, 1) ON CONFLICT (a, b) DO NOTHING'));
  assert.equal(db.exec('INSERT INTO t VALUES (1, 9, 9, 1), (9, 2, 2, 1) ON CONFLICT DO NOTHING').changes, 0);
  fails('CATALOG_ERROR', () => db.exec('INSERT INTO t VALUES (3, 1, 1, 1) ON CONFLICT (b, a) DO NOTHING'));
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO t VALUES (1, 0, 0, 5) ON CONFLICT (id) DO UPDATE SET n = excluded.n * 2'));
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO t VALUES (1, 0, 0, 5) ON CONFLICT (id) DO UPDATE SET a = 2, b = 2'));
  assert.deepEqual(rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 1, 1, 1], [2, 2, 2, 2]]);
});

dbTest('§5 a multi-row INSERT sees the rows it already added, for upserts and self references', db => {
  db.exec('CREATE TABLE hits (k TEXT PRIMARY KEY, n INTEGER)');
  db.exec("INSERT INTO hits VALUES ('a', 1), ('b', 1), ('a', 5), ('a', 7) ON CONFLICT (k) DO UPDATE SET n = n + excluded.n");
  assert.deepEqual(rows(db, 'SELECT k, n FROM hits ORDER BY k'), [['a', 13], ['b', 1]]);
  db.exec('CREATE TABLE tree (id INTEGER PRIMARY KEY, up INTEGER REFERENCES tree)');
  db.exec('INSERT INTO tree VALUES (1, 1), (2, 1), (3, 2)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO tree VALUES (4, 3), (5, 99)'));
  assert.deepEqual(column(db, 'SELECT id FROM tree ORDER BY id'), [1, 2, 3]);
});

dbTest('§5 a SET NULL that breaks NOT NULL undoes the whole cascade, its indexes and nothing else', db => {
  db.execMany(`CREATE TABLE p (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
    CREATE TABLE a (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p ON DELETE CASCADE);
    CREATE TABLE b (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES p ON DELETE SET NULL);
    CREATE INDEX a_pid ON a (pid);
    INSERT INTO p VALUES (1, 'x'), (2, 'y'); INSERT INTO a VALUES (1, 1), (2, 1), (3, 2); INSERT INTO b VALUES (1, 1);`);
  const tx = db.begin();
  tx.exec("INSERT INTO p VALUES (3, 'z')");
  fails('CONSTRAINT_VIOLATION', () => tx.exec('DELETE FROM p'));
  assert.equal(tx.status, 'active');
  assert.deepEqual(tx.exec('SELECT id FROM a WHERE pid = 1 ORDER BY id').rows, [[1], [2]]);
  fails('CONSTRAINT_VIOLATION', () => tx.exec("INSERT INTO p VALUES (4, 'x')"));
  tx.commit();
  assert.deepEqual(rows(db, "SELECT id FROM p WHERE code = 'z'"), [[3]]);
  assert.deepEqual(db.integrityCheck(), { ok: true, errors: [] });
});

dbTest('§5 UPDATE computes every right side from the old row; a parent table cannot be dropped, a self-reference can', db => {
  db.execMany('CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER); INSERT INTO t VALUES (1, 10, 20)');
  db.exec('UPDATE t SET a = b, b = a, id = id + a');
  assert.deepEqual(rows(db, 'SELECT * FROM t'), [[11, 20, 10]]);
  fails('CATALOG_ERROR', () => db.exec('UPDATE t SET a = 1, a = 2'));
  db.execMany('CREATE TABLE c (tid INTEGER REFERENCES t); CREATE TABLE s (id INTEGER PRIMARY KEY, up INTEGER REFERENCES s)');
  db.exec('INSERT INTO s VALUES (1, 1)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('DROP TABLE t'));
  db.execMany('DROP TABLE s; DROP TABLE c; DROP TABLE t');
  fails('CATALOG_ERROR', () => db.exec('SELECT * FROM t'));
});

// ---- Queries ---------------------------------------------------------------------------------------------------------

dbTest('§6 LAG/LEAD take offset and default, frames can be empty, and bad offsets are INVALID_ARGUMENT', db => {
  db.execMany('CREATE TABLE w (id INTEGER PRIMARY KEY, v INTEGER); INSERT INTO w VALUES (1, 10), (2, NULL), (3, 30), (4, 40)');
  assert.deepEqual(rows(db, `SELECT LAG(v, 2, -1) OVER (ORDER BY id), LEAD(v, 1, -1) OVER (ORDER BY id), LAG(v, 0) OVER (ORDER BY id),
    SUM(v) OVER (ORDER BY id ROWS BETWEEN 3 FOLLOWING AND 5 FOLLOWING), COUNT(*) OVER (ORDER BY id ROWS BETWEEN 1 FOLLOWING AND 1 PRECEDING),
    SUM(v) OVER (ORDER BY id ROWS 1 PRECEDING) FROM w ORDER BY id`), [
    [-1, null, 10, 40, 0, 10], [-1, 30, null, null, 0, 10], [10, 40, 30, null, 0, 30], [null, -1, 40, null, 0, 70]]);
  fails('INVALID_ARGUMENT', () => db.exec('SELECT LAG(v, -1) OVER (ORDER BY id) FROM w'));
  fails('INVALID_ARGUMENT', () => db.exec('SELECT SUM(v) OVER (ORDER BY id ROWS ? PRECEDING) FROM w', [-1]));
});

dbTest('§6 set operations take ordered operands in brackets, name columns from the left and check types', db => {
  db.execMany('CREATE TABLE n (v INTEGER); INSERT INTO n VALUES (1), (2), (3), (4)');
  const result = db.exec('(SELECT v AS x FROM n ORDER BY v DESC LIMIT 1) UNION ALL (SELECT v AS y FROM n ORDER BY v LIMIT 2) ORDER BY x DESC LIMIT 2');
  assert.deepEqual([result.columns, result.rows], [['x'], [[4], [2]]]);
  assert.deepEqual(rows(db, 'SELECT 1 UNION ALL (SELECT 2 EXCEPT SELECT 2)'), [[1]]);
  fails('TYPE_ERROR', () => db.exec("SELECT 1 UNION SELECT 'a'"));
  for (const sql of ['LIMIT -1', "LIMIT 'a'", 'LIMIT 1.0', 'LIMIT 1 OFFSET -1', 'LIMIT NULL']) {
    assert.throws(() => db.exec(`SELECT v FROM n ${sql}`), error => error instanceof VaultError && ['INVALID_ARGUMENT', 'TYPE_ERROR'].includes(error.code), sql);
  }
});

dbTest('§6 ORDER BY prefers a unique output name, aliases hide the table name, inner names hide outer ones', db => {
  db.execMany('CREATE TABLE t (id INTEGER, a INTEGER); INSERT INTO t VALUES (1, 3), (2, 1), (3, 2)');
  assert.deepEqual(rows(db, 'SELECT id, -a AS a FROM t ORDER BY a'), [[1, -3], [3, -2], [2, -1]]);
  assert.deepEqual(column(db, 'SELECT id FROM t ORDER BY a % 2 DESC, a'), [2, 1, 3]);
  fails('CATALOG_ERROR', () => db.exec('SELECT t.id FROM t AS x'));
  assert.deepEqual(column(db, 'SELECT id FROM t AS o WHERE EXISTS (SELECT NULL FROM t WHERE id = o.a AND a < o.a) ORDER BY id'), [1, 3]);
  assert.deepEqual(db.exec('SELECT x.*, 1 AS id FROM t AS x WHERE id = 1').columns, ['id', 'a', 'id']);
});

dbTest('§6 outer joins chain left to right, and brackets change what is padded', db => {
  db.execMany(`CREATE TABLE a (i INTEGER); CREATE TABLE b (i INTEGER); CREATE TABLE c (i INTEGER);
    INSERT INTO a VALUES (1), (2); INSERT INTO b VALUES (2), (3); INSERT INTO c VALUES (3), (4);`);
  assert.deepEqual(rows(db, 'SELECT a.i, b.i, c.i FROM a FULL JOIN b ON a.i = b.i FULL JOIN c ON b.i = c.i ORDER BY 1 * a.i, b.i, c.i'),
    [[1, null, null], [2, 2, null], [null, 3, 3], [null, null, 4]]);
  assert.deepEqual(rows(db, 'SELECT a.i, b.i, c.i FROM a LEFT JOIN b ON a.i = b.i JOIN c ON b.i < c.i ORDER BY a.i, c.i'), [[2, 2, 3], [2, 2, 4]]);
  assert.deepEqual(rows(db, 'SELECT a.i, b.i, c.i FROM a LEFT JOIN (b JOIN c ON b.i < c.i) ON a.i = b.i ORDER BY a.i, c.i'),
    [[1, null, null], [2, 2, 3], [2, 2, 4]]);
  fails('CATALOG_ERROR', () => db.exec('SELECT 1 FROM a, b JOIN c ON a.i = c.i'));
});

test('§6 recursion stops exactly at maxRecursionDepth: depth n is allowed, a row at n + 1 is INVALID_ARGUMENT', () => {
  const count = last => `WITH RECURSIVE r (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM r WHERE n < ${last}) SELECT MAX(n) FROM r`;
  for (const maxRecursionDepth of [0, 5]) {
    using(new MemVfs(), db => {
      assert.deepEqual(rows(db, count(maxRecursionDepth)), [[maxRecursionDepth]]);
      fails('INVALID_ARGUMENT', () => db.exec(count(maxRecursionDepth + 1)));
    }, { maxRecursionDepth });
  }
  using(new MemVfs(), db => {
    assert.deepEqual(rows(db, count(1000)), [[1000]]);
    fails('INVALID_ARGUMENT', () => db.exec(count(1001)));
  });
});

// ---- Transactions and isolation --------------------------------------------------------------------------------------

dbTest('§1/§7 savepoint API names match exactly, SQL names fold, and a finished transaction refuses every operation', db => {
  db.exec('CREATE TABLE t (id INTEGER)');
  const tx = db.begin();
  tx.savepoint('Point One');
  tx.exec('INSERT INTO t VALUES (1)');
  tx.exec('SAVEPOINT Nested');
  tx.exec('INSERT INTO t VALUES (2)');
  fails('TRANSACTION_ERROR', () => tx.rollbackTo('point one'));
  tx.rollbackTo('nested');
  assert.deepEqual(tx.exec('SELECT id FROM t').rows, [[1]]);
  tx.rollbackTo('Point One');
  fails('TRANSACTION_ERROR', () => tx.release('nested'), 'newer points are gone');
  tx.exec('INSERT INTO t VALUES (3)');
  tx.release('Point One');
  fails('TRANSACTION_ERROR', () => tx.exec('BEGIN'));
  tx.commit();
  for (const run of [() => tx.exec('SELECT 1'), () => tx.savepoint('x'), () => tx.rollbackTo('x'), () => tx.release('x'), () => tx.rollback()]) {
    fails('TRANSACTION_ERROR', run);
  }
  assert.equal(tx.status, 'committed');
  assert.deepEqual(rows(db, 'SELECT id FROM t'), [[3]]);
});

// A -rw-> B -rw-> C: A reads what B writes, B reads what C writes.
function pivot(run) {
  using(new MemVfs(), db => {
    db.execMany('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER); INSERT INTO t VALUES (1, 0), (2, 0), (3, 0)');
    const [a, b, c] = [db.begin(), db.begin(), db.begin()];
    a.exec('SELECT v FROM t WHERE id = 1');
    b.exec('SELECT v FROM t WHERE id = 2');
    b.exec('UPDATE t SET v = 1 WHERE id = 1');
    c.exec('UPDATE t SET v = 1 WHERE id = 2');
    run({ a, b, c, values: () => column(db, 'SELECT v FROM t ORDER BY id') });
  });
}

test('§7.4 in A → B → C the pivot fails when C committed first, C fails when B did, and a rolled-back part is harmless', () => {
  pivot(({ a, b, c, values }) => {
    c.commit();
    fails('SERIALIZATION_FAILURE', () => b.commit());
    assert.equal(b.status, 'aborted');
    a.commit();
    assert.deepEqual(values(), [0, 1, 0]);
  });
  pivot(({ a, b, c, values }) => {
    b.commit();
    fails('SERIALIZATION_FAILURE', () => c.commit());
    a.commit();
    assert.deepEqual(values(), [1, 0, 0]);
  });
  pivot(({ a, b, c, values }) => {
    b.rollback();
    c.commit();
    a.commit();
    assert.deepEqual(values(), [0, 1, 0]);
  });
  pivot(({ a, b, c, values }) => {
    a.rollback();
    c.commit();
    b.commit();
    assert.deepEqual(values(), [1, 1, 0]);
  });
});

// Two overlapping transactions read with `reads[i]` and then insert `inserts[i]`; returns whether the second one committed.
function readThenInsert(reads, inserts, { firstDoneEarly = false } = {}) {
  return using(new MemVfs(), db => {
    db.execMany('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER); CREATE INDEX t_v ON t (v); INSERT INTO t VALUES (1, 1), (2, 7), (3, 25)');
    const one = db.begin(), two = db.begin();
    const step = (tx, i) => { tx.exec(reads[i]); tx.exec(`INSERT INTO t VALUES (${inserts[i]})`); };
    step(one, 0);
    if (firstDoneEarly) one.commit();
    step(two, 1);
    if (!firstDoneEarly) one.commit();
    try { two.commit(); return true; } catch (error) {
      assert.equal(error.code, 'SERIALIZATION_FAILURE');
      return false;
    }
  });
}

test('§7.3 range reads honour open and closed ends: rows on an excluded end do not conflict', () => {
  const open = ['SELECT id FROM t WHERE v > 5 AND v < 10', 'SELECT id FROM t WHERE v > 20 AND v < 30'];
  const closed = ['SELECT id FROM t WHERE v >= 5 AND v <= 10', 'SELECT id FROM t WHERE v >= 20 AND v <= 30'];
  for (const inserts of [['10, 20', '11, 5'], ['10, 30', '11, 10']]) {
    assert.equal(readThenInsert(open, inserts), true, inserts.join(' and '));
    assert.equal(readThenInsert(closed, inserts), false, inserts.join(' and '));
  }
});

test('§7.3/§7.5 a lookup that finds nothing still counts as a read, also after the reader committed', () => {
  const reads = ['SELECT id FROM t WHERE id = 100', 'SELECT id FROM t WHERE id = 200'];
  assert.equal(readThenInsert(reads, ['200, 0', '100, 0']), false);
  assert.equal(readThenInsert(reads, ['200, 0', '100, 0'], { firstDoneEarly: true }), false);
  assert.equal(readThenInsert(reads, ['300, 0', '400, 0'], { firstDoneEarly: true }), true);
});

// ---- Lifecycle and faults --------------------------------------------------------------------------------------------

test('§1 close rolls back open transactions, frees every handle and makes every method DATABASE_CLOSED', () => {
  const vfs = new MemVfs();
  const db = open(vfs);
  db.execMany('CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1)');
  const tx = db.begin();
  tx.exec('INSERT INTO t VALUES (2)');
  db.exec('BEGIN');
  db.exec('INSERT INTO t VALUES (3)');
  db.close();
  db.close();
  assert.equal(tx.status, 'aborted');
  assert.equal(vfs.openFds, 0);
  for (const call of ['begin', 'checkpoint', 'vacuum', 'integrityCheck', 'stats']) fails('DATABASE_CLOSED', () => db[call](), call);
  fails('DATABASE_CLOSED', () => db.exec('SELECT ('));
  fails('DATABASE_CLOSED', () => db.execMany(''));
  using(vfs, again => {
    assert.deepEqual(rows(again, 'SELECT id FROM t'), [[1]]);
    assert.equal(again.stats().activeTransactions, 0);
  });
});

test('§1/§8 options and arguments are validated; createIfMissing: false is IO_ERROR and creates nothing', () => {
  const vfs = new MemVfs();
  fails('IO_ERROR', () => open(vfs, { createIfMissing: false }));
  assert.deepEqual(vfs.list(), []);
  assert.equal(vfs.openFds, 0);
  for (const bad of [{ createIfMissing: 1 }, { cachePages: -1 }, { cachePages: 1.5 }, { maxRecursionDepth: -1 }, { maxRecursionDepth: '9' }, { pageSize: 'x' }]) {
    fails('INVALID_ARGUMENT', () => open(new MemVfs(), bad), JSON.stringify(bad));
  }
  fails('INVALID_ARGUMENT', () => openDatabase('', { vfs: new MemVfs() }));
  using(vfs, db => {
    fails('INVALID_ARGUMENT', () => db.begin({ readOnly: 1 }));
    db.exec('CREATE TABLE t (id INTEGER)');
  }, { cachePages: 0 });
  using(vfs, db => assert.deepEqual(rows(db, 'SELECT * FROM t'), []), { createIfMissing: false, cachePages: 0 });
});

const bigText = (id, size) => `${id}:`.padEnd(size, 'k');

test('§9 read and write may move fewer bytes than asked: the engine carries on from the returned count', () => {
  const vfs = new MemVfs();
  Object.assign(vfs, { maxRead: 700, maxWrite: 900 });
  const body = 'z'.repeat(9000);
  using(vfs, db => {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)');
    for (let id = 1; id <= 8; id += 1) db.exec('INSERT INTO t VALUES (?, ?)', [id, `${id}${body}`]);
    db.checkpoint();
    db.exec('UPDATE t SET body = ? WHERE id = 8', ['last']);
  });
  using(vfs.after('power'), db => {
    assert.deepEqual(db.integrityCheck(), { ok: true, errors: [] });
    assert.deepEqual(rows(db, 'SELECT id, LENGTH(body) FROM t ORDER BY id'), [1, 2, 3, 4, 5, 6, 7, 8].map(id => [id, id === 8 ? 4 : 9001]));
  });
});

// Forty rows checkpointed into the data file, so a cold start has to read them back.
function coldFile() {
  const vfs = new MemVfs();
  using(vfs, db => {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)');
    for (let id = 1; id <= 40; id += 1) db.exec('INSERT INTO t VALUES (?, ?)', [id, bigText(id, 600)]);
    db.checkpoint();
  });
  return vfs;
}

test('§8/§9 a failed read during a query is IO_ERROR, never an empty result, and the query works afterwards', () => {
  const vfs = coldFile();
  using(vfs, db => {
    vfs.hook = op => { if (op === 'read') throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    fails('IO_ERROR', () => db.exec('SELECT COUNT(*) FROM t'));
    fails('IO_ERROR', () => db.exec('SELECT body FROM t WHERE id = 33'));
    vfs.hook = null;
    assert.deepEqual(rows(db, 'SELECT COUNT(*) FROM t'), [[40]]);
    db.exec('DELETE FROM t WHERE id = 1');
    assert.deepEqual(rows(db, 'SELECT COUNT(*) FROM t'), [[39]]);
  }, { cachePages: 0 });
});

test('§9 a commit whose first sync failed never comes back, even after a later commit and a power cut', () => {
  const vfs = new MemVfs();
  const db = open(vfs);
  db.execMany('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO t VALUES (1, NULL)');
  const tx = db.begin();
  tx.exec('INSERT INTO t VALUES (2, ?)', ['x'.repeat(5000)]);
  let armed = true;
  vfs.hook = op => { if (op === 'sync' && armed) { armed = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }); } };
  fails('IO_ERROR', () => tx.commit());
  assert.equal(tx.status, 'aborted');
  vfs.hook = null;
  assert.deepEqual(column(db, 'SELECT id FROM t ORDER BY id'), [1]);
  db.exec('INSERT INTO t VALUES (3, NULL)');
  for (const crash of ['power', 'kill']) {
    using(vfs.after(crash), again => {
      assert.deepEqual(column(again, 'SELECT id FROM t ORDER BY id'), [1, 3], crash);
      assert.equal(again.integrityCheck().ok, true);
    });
  }
});

// Lets `act` run until its nth changing call, where the machine dies: that call and all later ones fail.
function dieAt(nth, prepare, act) {
  const vfs = prepare();
  let calls = 0, db = null;
  vfs.hook = op => {
    if (op !== 'read' && (calls += 1) > nth) throw Object.assign(new Error('EIO'), { code: 'EIO' });
  };
  try { db = open(vfs); act(db); } catch (error) { if (!(error instanceof VaultError)) throw error; }
  const died = calls > nth;
  const images = ['kill', 'power'].map(crash => [crash, vfs.after(crash)]);
  try { db?.close(); } catch { /* The dead machine cannot close cleanly either. */ }
  return { died, images };
}

function survivesEveryDeath(prepare, act, check) {
  let nth = 0;
  for (; nth < 400; nth += 1) {
    const { died, images } = dieAt(nth, prepare, act);
    for (const [crash, image] of images) {
      using(image, db => {
        assert.deepEqual(db.integrityCheck(), { ok: true, errors: [] }, `${crash} at call ${nth}`);
        check(db, `${crash} at call ${nth}`, died);
      });
    }
    if (!died) break;
  }
  assert.ok(nth >= 2 && nth < 400, `the operation made ${nth} changing calls`);
}

// Commits left in the log on top of a checkpointed file, with half of the rows deleted.
function busyFile() {
  const vfs = coldFile();
  const db = open(vfs);
  db.exec('DELETE FROM t WHERE id > 20');
  db.exec('INSERT INTO t VALUES (99, ?)', [bigText(99, 5000)]);
  const image = vfs.after('kill');
  db.close();
  return image;
}

const busyIds = [...Array.from({ length: 20 }, (_, i) => i + 1), 99];
const hasBusyRows = (db, label) => {
  assert.deepEqual(rows(db, 'SELECT id, body FROM t ORDER BY id'), busyIds.map(id => [id, bigText(id, id === 99 ? 5000 : 600)]), label);
};

test('§9 a checkpoint or a vacuum may die at any single disk call, renames and deletes included, and every committed row is still there', () => {
  survivesEveryDeath(busyFile, db => { db.checkpoint(); db.vacuum(); }, hasBusyRows);
});

test('§9 a commit may die at any single disk call and is then there whole or not at all; a finished one is always there', () => {
  const act = db => {
    db.exec('BEGIN');
    db.exec("UPDATE t SET body = 'new'");
    db.exec('INSERT INTO t VALUES (100, NULL)');
    db.exec('COMMIT');
  };
  // Short writes split the commit, so the machine can also die between two parts of it.
  const slowDisk = () => Object.assign(busyFile(), { maxWrite: 2500 });
  survivesEveryDeath(slowDisk, act, (db, label, died) => {
    const changed = rows(db, 'SELECT id FROM t WHERE id = 100').length === 1;
    if (!changed && died) return hasBusyRows(db, label);
    assert.deepEqual(rows(db, "SELECT COUNT(*) FROM t WHERE body = 'new'"), [[21]], label);
  });
});

test('§9 one flipped bit in any page of the data file is CORRUPTION_ERROR on open or integrityCheck', () => {
  const pristine = coldFile();
  const name = pristine.largest(), size = pristine.sizeOf(name);
  assert.ok(size >= 4 * 4096, `${size} bytes`);
  for (let page = 0; page * 4096 < size; page += 1) {
    for (const at of [0, 1777, 4095]) {
      const vfs = pristine.after('kill'), offset = page * 4096 + at;
      if (offset >= size) continue;
      vfs.flip(name, offset);
      let db = null;
      fails('CORRUPTION_ERROR', () => { db = open(vfs); db.integrityCheck(); }, `offset ${offset}`);
      try { db?.close(); } catch { /* A damaged database may refuse to close. */ }
    }
  }
});

test('§11 --json prints [] with the error on stderr; a missing input file is IO_ERROR and creates no database', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdb-strict-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const bin = fileURLToPath(new URL('../bin/vaultdb.js', import.meta.url)), dir = path.join(root, 'db');
  const cli = (...args) => spawnSync(process.execPath, [bin, dir, ...args], { encoding: 'utf8', input: '', timeout: 30_000, windowsHide: true });
  const missing = cli('--json', '-f', path.join(root, 'none.sql'));
  assert.deepEqual([missing.status, missing.stdout, /^ERROR \[IO_ERROR\]: .+\r?\n$/.test(missing.stderr)], [1, '[]\n', true]);
  assert.equal(fs.existsSync(dir), false);
  const broken = cli('-c', 'CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1); INSERT INTO t VALUES (1)', '--json');
  assert.deepEqual([broken.status, broken.stdout, broken.stderr.startsWith('ERROR [CONSTRAINT_VIOLATION]: ')], [1, '[]\n', true]);
  const kept = cli('-c', 'SELECT id FROM t', '--json');
  assert.deepEqual([kept.status, JSON.parse(kept.stdout).map(result => result.rows)], [0, [[[1]]]]);
});
