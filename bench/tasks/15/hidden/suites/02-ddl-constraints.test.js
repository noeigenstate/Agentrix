import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

// Suite 02: DDL, identifiers, keys, CHECK/DEFAULT, foreign key actions, ON CONFLICT and statement atomicity.

function dbTest(name, body) {
  test(`02 ${name}`, () => {
    const db = openDatabase('virtual://db', { vfs: createFaultVfs() });
    try {
      body(db);
    } finally {
      db.close();
    }
  });
}

function rows(db, sql, params) {
  return db.exec(sql, params).rows;
}

function fails(code, fn) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof VaultError, `expected VaultError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code);
    return true;
  });
}

function seed(db, ...statements) {
  for (const sql of statements) db.exec(sql);
}

dbTest('composite PRIMARY KEY rejects only full-key duplicates and reports changes', (db) => {
  seed(db, 'CREATE TABLE pk (a INTEGER, b TEXT, v INTEGER, PRIMARY KEY (a, b))');
  assert.equal(db.exec("INSERT INTO pk (a, b, v) VALUES (1, 'x', 1), (1, 'y', 2), (2, 'x', 3)").changes, 3);
  fails('CONSTRAINT_VIOLATION', () => db.exec("INSERT INTO pk (a, b, v) VALUES (1, 'x', 9)"));
  assert.equal(db.exec('UPDATE pk SET v = v + 10 WHERE a = 1').changes, 2);
  assert.deepEqual(rows(db, 'SELECT a, b, v FROM pk ORDER BY a, b'), [[1, 'x', 11], [1, 'y', 12], [2, 'x', 3]]);
  assert.equal(db.exec("DELETE FROM pk WHERE b = 'x'").changes, 2);
});

dbTest('single-column UNIQUE allows many NULLs but rejects duplicate values', (db) => {
  seed(db, 'CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT UNIQUE)');
  db.exec("INSERT INTO u (id, email) VALUES (1, NULL), (2, NULL), (3, 'a@x'), (4, NULL)");
  fails('CONSTRAINT_VIOLATION', () => db.exec("INSERT INTO u (id, email) VALUES (5, 'a@x')"));
  fails('CONSTRAINT_VIOLATION', () => db.exec("UPDATE u SET email = 'a@x' WHERE id = 1"));
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM u WHERE email IS NULL'), [[3]]);
});

dbTest('composite UNIQUE treats any NULL component as distinct', (db) => {
  seed(db, 'CREATE TABLE cu (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, UNIQUE (a, b))');
  db.exec('INSERT INTO cu (id, a, b) VALUES (1, 1, NULL), (2, 1, NULL), (3, NULL, NULL), (4, NULL, NULL), (5, 1, 2)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO cu (id, a, b) VALUES (6, 1, 2)'));
  db.exec('INSERT INTO cu (id, a, b) VALUES (7, 2, 1)');
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM cu'), [[6]]);
});

dbTest('CHECK passes TRUE and NULL and rejects only FALSE', (db) => {
  seed(db, 'CREATE TABLE ck (id INTEGER PRIMARY KEY, v INTEGER CHECK (v > 0), w INTEGER, CHECK (w IS NULL OR w < v))');
  db.exec('INSERT INTO ck (id, v, w) VALUES (1, 5, 1), (2, NULL, 3), (3, 2, NULL)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO ck (id, v, w) VALUES (4, 0, NULL)'));
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO ck (id, v, w) VALUES (5, 3, 3)'));
  fails('CONSTRAINT_VIOLATION', () => db.exec('UPDATE ck SET v = -1 WHERE id = 1'));
  assert.deepEqual(rows(db, 'SELECT id, v, w FROM ck ORDER BY id'), [[1, 5, 1], [2, null, 3], [3, 2, null]]);
});

dbTest('DEFAULT fills omitted columns and NOT NULL rejects explicit NULL', (db) => {
  seed(db, "CREATE TABLE d (id INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 7, s TEXT DEFAULT 'n/a', f BOOLEAN DEFAULT false)");
  db.exec('INSERT INTO d (id) VALUES (1)');
  db.exec("INSERT INTO d (id, n, s) VALUES (2, 3, NULL)");
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO d (id, n) VALUES (3, NULL)'));
  fails('CONSTRAINT_VIOLATION', () => db.exec('UPDATE d SET n = NULL WHERE id = 1'));
  const result = db.exec('SELECT * FROM d ORDER BY id');
  assert.deepEqual(result.columns, ['id', 'n', 's', 'f']);
  assert.deepEqual(result.rows, [[1, 7, 'n/a', false], [2, 3, null, false]]);
});

dbTest('FOREIGN KEY requires an existing parent unless the child key is NULL', (db) => {
  seed(db, 'CREATE TABLE p (id INTEGER PRIMARY KEY)', 'INSERT INTO p (id) VALUES (1), (2)');
  seed(db, 'CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER, FOREIGN KEY (pid) REFERENCES p (id))');
  db.exec('INSERT INTO c (id, pid) VALUES (1, 1), (2, NULL)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO c (id, pid) VALUES (3, 99)'));
  fails('CONSTRAINT_VIOLATION', () => db.exec('UPDATE c SET pid = 42 WHERE id = 2'));
  assert.deepEqual(rows(db, 'SELECT id, pid FROM c ORDER BY id'), [[1, 1], [2, null]]);
});

dbTest('ON DELETE CASCADE removes matching children only', (db) => {
  seed(db, 'CREATE TABLE p (id INTEGER PRIMARY KEY)', 'INSERT INTO p (id) VALUES (1), (2)');
  seed(db, 'CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p (id) ON DELETE CASCADE)');
  db.exec('INSERT INTO c (id, pid) VALUES (10, 1), (11, 1), (12, 2), (13, NULL)');
  db.exec('DELETE FROM p WHERE id = 1');
  assert.deepEqual(rows(db, 'SELECT id, pid FROM c ORDER BY id'), [[12, 2], [13, null]]);
});

dbTest('ON DELETE RESTRICT blocks the whole statement', (db) => {
  seed(db, 'CREATE TABLE p (id INTEGER PRIMARY KEY)', 'INSERT INTO p (id) VALUES (1), (2), (3)');
  seed(db, 'CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p (id) ON DELETE RESTRICT)');
  db.exec('INSERT INTO c (id, pid) VALUES (10, 2)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('DELETE FROM p'));
  assert.deepEqual(rows(db, 'SELECT id FROM p ORDER BY id'), [[1], [2], [3]]);
  db.exec('DELETE FROM p WHERE id <> 2');
  assert.deepEqual(rows(db, 'SELECT id FROM p ORDER BY id'), [[2]]);
});

dbTest('ON DELETE SET NULL clears the child key', (db) => {
  seed(db, 'CREATE TABLE p (id INTEGER PRIMARY KEY)', 'INSERT INTO p (id) VALUES (1), (2)');
  seed(db, 'CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p (id) ON DELETE SET NULL)');
  db.exec('INSERT INTO c (id, pid) VALUES (10, 1), (11, 2)');
  db.exec('DELETE FROM p WHERE id = 1');
  assert.deepEqual(rows(db, 'SELECT id, pid FROM c ORDER BY id'), [[10, null], [11, 2]]);
});

dbTest('ON UPDATE CASCADE rewrites child keys to the new parent key', (db) => {
  seed(db, 'CREATE TABLE p (id INTEGER PRIMARY KEY, name TEXT)', "INSERT INTO p (id, name) VALUES (1, 'a'), (2, 'b')");
  seed(db, 'CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p (id) ON UPDATE CASCADE)');
  db.exec('INSERT INTO c (id, pid) VALUES (10, 1), (11, 1), (12, 2)');
  db.exec('UPDATE p SET id = 100 WHERE id = 1');
  assert.deepEqual(rows(db, 'SELECT id, pid FROM c ORDER BY id'), [[10, 100], [11, 100], [12, 2]]);
  db.exec("UPDATE p SET name = 'z' WHERE id = 2");
  assert.deepEqual(rows(db, 'SELECT pid FROM c WHERE id = 12'), [[2]]);
});

dbTest('ON UPDATE RESTRICT blocks key changes and ON UPDATE SET NULL clears children', (db) => {
  seed(db, 'CREATE TABLE p1 (id INTEGER PRIMARY KEY)', 'INSERT INTO p1 (id) VALUES (1), (2)');
  seed(db, 'CREATE TABLE c1 (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p1 (id) ON UPDATE RESTRICT)');
  db.exec('INSERT INTO c1 (id, pid) VALUES (10, 1)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('UPDATE p1 SET id = id + 10'));
  assert.deepEqual(rows(db, 'SELECT id FROM p1 ORDER BY id'), [[1], [2]]);
  seed(db, 'CREATE TABLE p2 (id INTEGER PRIMARY KEY)', 'INSERT INTO p2 (id) VALUES (1), (2)');
  seed(db, 'CREATE TABLE c2 (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p2 (id) ON UPDATE SET NULL)');
  db.exec('INSERT INTO c2 (id, pid) VALUES (10, 1), (11, 2)');
  db.exec('UPDATE p2 SET id = 5 WHERE id = 1');
  assert.deepEqual(rows(db, 'SELECT id, pid FROM c2 ORDER BY id'), [[10, null], [11, 2]]);
});

dbTest('cascades run through several levels and a RESTRICT below aborts everything', (db) => {
  seed(db, 'CREATE TABLE g (id INTEGER PRIMARY KEY)', 'INSERT INTO g (id) VALUES (1), (2)');
  seed(db, 'CREATE TABLE m (id INTEGER PRIMARY KEY, gid INTEGER REFERENCES g (id) ON DELETE CASCADE)');
  seed(db, 'CREATE TABLE k (id INTEGER PRIMARY KEY, mid INTEGER REFERENCES m (id) ON DELETE CASCADE)');
  seed(db, 'CREATE TABLE r (id INTEGER PRIMARY KEY, kid INTEGER REFERENCES k (id) ON DELETE RESTRICT)');
  db.exec('INSERT INTO m (id, gid) VALUES (10, 1), (11, 1), (20, 2)');
  db.exec('INSERT INTO k (id, mid) VALUES (100, 10), (101, 11), (200, 20)');
  db.exec('INSERT INTO r (id, kid) VALUES (1, 200)');
  db.exec('DELETE FROM g WHERE id = 1');
  assert.deepEqual(rows(db, 'SELECT id FROM m ORDER BY id'), [[20]]);
  assert.deepEqual(rows(db, 'SELECT id FROM k ORDER BY id'), [[200]]);
  fails('CONSTRAINT_VIOLATION', () => db.exec('DELETE FROM g WHERE id = 2'));
  assert.deepEqual(rows(db, 'SELECT (SELECT COUNT(*) FROM g) AS g, (SELECT COUNT(*) FROM m) AS m, (SELECT COUNT(*) FROM k) AS k'), [[1, 1, 1]]);
});

dbTest('self-referencing ON DELETE CASCADE terminates on a cycle', (db) => {
  seed(db, 'CREATE TABLE emp (id INTEGER PRIMARY KEY, mgr INTEGER REFERENCES emp (id) ON DELETE CASCADE)');
  seed(db, 'INSERT INTO emp (id, mgr) VALUES (1, NULL)', 'INSERT INTO emp (id, mgr) VALUES (2, 1)');
  seed(db, 'INSERT INTO emp (id, mgr) VALUES (3, 2)', 'INSERT INTO emp (id, mgr) VALUES (4, NULL)', 'INSERT INTO emp (id, mgr) VALUES (5, 4)');
  db.exec('UPDATE emp SET mgr = 3 WHERE id = 1');
  db.exec('DELETE FROM emp WHERE id = 2');
  assert.deepEqual(rows(db, 'SELECT id, mgr FROM emp ORDER BY id'), [[4, null], [5, 4]]);
});

dbTest('ON CONFLICT DO NOTHING skips conflicting rows and keeps the rest', (db) => {
  seed(db, 'CREATE TABLE kv (k TEXT PRIMARY KEY, n INTEGER)', "INSERT INTO kv (k, n) VALUES ('a', 1)");
  db.exec("INSERT INTO kv (k, n) VALUES ('a', 9) ON CONFLICT (k) DO NOTHING");
  db.exec("INSERT INTO kv (k, n) VALUES ('b', 2), ('a', 8), ('c', 3) ON CONFLICT (k) DO NOTHING");
  assert.deepEqual(rows(db, 'SELECT k, n FROM kv ORDER BY k'), [['a', 1], ['b', 2], ['c', 3]]);
});

dbTest('ON CONFLICT DO UPDATE uses excluded values and honours its WHERE', (db) => {
  seed(db, 'CREATE TABLE kv (k TEXT PRIMARY KEY, n INTEGER, hits INTEGER DEFAULT 0)');
  db.exec("INSERT INTO kv (k, n) VALUES ('a', 3), ('b', 4)");
  const upsert = 'INSERT INTO kv (k, n) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET n = excluded.n, hits = kv.hits + 1 WHERE excluded.n > kv.n';
  db.exec(upsert, ['a', 5]);
  db.exec(upsert, ['b', 1]);
  db.exec(upsert, ['c', 7]);
  assert.deepEqual(rows(db, 'SELECT k, n, hits FROM kv ORDER BY k'), [['a', 5, 1], ['b', 4, 0], ['c', 7, 0]]);
  db.exec("INSERT INTO kv (k, n) VALUES ('a', 1) ON CONFLICT (k) DO UPDATE SET n = kv.n + excluded.n");
  assert.deepEqual(rows(db, "SELECT n FROM kv WHERE k = 'a'"), [[6]]);
});

dbTest('a multi-row INSERT that fails on a later row inserts nothing', (db) => {
  seed(db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER CHECK (v < 100))', 'INSERT INTO t (id, v) VALUES (1, 1)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO t (id, v) VALUES (2, 2), (3, 3), (1, 4)'));
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO t (id, v) VALUES (4, 4), (5, 500)'));
  fails('TYPE_ERROR', () => db.exec("INSERT INTO t (id, v) VALUES (6, 6), (7, 'seven')"));
  assert.deepEqual(rows(db, 'SELECT id, v FROM t ORDER BY id'), [[1, 1]]);
});

dbTest('an UPDATE that fails midway leaves every row unchanged', (db) => {
  seed(db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER CHECK (v < 4))', 'INSERT INTO t (id, v) VALUES (1, 1), (2, 2), (3, 3)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('UPDATE t SET v = v + 1'));
  assert.deepEqual(rows(db, 'SELECT v FROM t ORDER BY id'), [[1], [2], [3]]);
  seed(db, 'CREATE TABLE big (id INTEGER PRIMARY KEY, v INTEGER)', 'INSERT INTO big (id, v) VALUES (1, 1), (2, 2), (3, 0)');
  fails('NUMERIC_OVERFLOW', () => db.exec('UPDATE big SET v = v + 9007199254740990'));
  fails('DIVISION_BY_ZERO', () => db.exec('UPDATE big SET v = 10 / v'));
  assert.deepEqual(rows(db, 'SELECT v FROM big ORDER BY id'), [[1], [2], [0]]);
});

dbTest('CREATE UNIQUE INDEX over duplicates fails and leaves no index behind', (db) => {
  seed(db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER)');
  db.exec('INSERT INTO t (id, a, b) VALUES (1, 1, NULL), (2, 1, NULL), (3, 2, 5)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('CREATE UNIQUE INDEX ux_a ON t (a)'));
  db.exec('INSERT INTO t (id, a, b) VALUES (4, 2, 6)');
  db.exec('CREATE UNIQUE INDEX ux_b ON t (b)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO t (id, a, b) VALUES (5, 9, 5)'));
  db.exec('DELETE FROM t WHERE id IN (2, 4)');
  db.exec('CREATE UNIQUE INDEX ux_a ON t (a)');
  fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO t (id, a, b) VALUES (6, 1, 7)'));
  assert.deepEqual(rows(db, 'SELECT id FROM t ORDER BY id'), [[1], [3]]);
});

dbTest('catalog errors for duplicates and missing objects; IF EXISTS is silent', (db) => {
  seed(db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER)', 'INSERT INTO t (id, a) VALUES (1, 1)', 'CREATE INDEX ix ON t (a)');
  fails('CATALOG_ERROR', () => db.exec('CREATE TABLE t (x INTEGER)'));
  fails('CATALOG_ERROR', () => db.exec('CREATE INDEX ix ON t (id)'));
  fails('CATALOG_ERROR', () => db.exec('DROP TABLE nope'));
  fails('CATALOG_ERROR', () => db.exec('DROP INDEX nope'));
  fails('CATALOG_ERROR', () => db.exec('SELECT missing FROM t'));
  fails('CATALOG_ERROR', () => db.exec('INSERT INTO ghost (x) VALUES (1)'));
  seed(db, 'DROP TABLE IF EXISTS nope', 'DROP INDEX IF EXISTS nope', 'DROP INDEX IF EXISTS ix', 'CREATE INDEX ix ON t (id)');
  db.exec('DROP TABLE t');
  fails('CATALOG_ERROR', () => db.exec('SELECT id FROM t'));
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  assert.deepEqual(rows(db, 'SELECT id FROM t'), []);
});

dbTest('unquoted identifiers fold to lower case while quoted ones keep their case', (db) => {
  seed(db, 'CREATE TABLE MixedCase (Val INTEGER)', 'INSERT INTO mixedcase (VAL) VALUES (1)');
  const folded = db.exec('SELECT vAl FROM MIXEDCASE');
  assert.deepEqual(folded.columns, ['val']);
  assert.deepEqual(folded.rows, [[1]]);
  seed(db, 'CREATE TABLE "Quoted" ("Val" INTEGER)', 'INSERT INTO "Quoted" ("Val") VALUES (2)');
  const quoted = db.exec('SELECT "Val" FROM "Quoted"');
  assert.deepEqual(quoted.columns, ['Val']);
  assert.deepEqual(quoted.rows, [[2]]);
  fails('CATALOG_ERROR', () => db.exec('SELECT "Val" FROM quoted'));
  fails('CATALOG_ERROR', () => db.exec('SELECT val FROM "Quoted"'));
  db.exec('CREATE TABLE quoted (x INTEGER)');
  assert.deepEqual(rows(db, 'SELECT "val" FROM "mixedcase"'), [[1]]);
});
