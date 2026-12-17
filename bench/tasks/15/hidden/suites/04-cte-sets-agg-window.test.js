import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

// Suite 04: CTEs (plain and recursive), left-associative set operations, aggregates, window functions and result shaping.

const SCHEMA = [
  'CREATE TABLE nums (id INTEGER PRIMARY KEY, g TEXT, x INTEGER)',
  "INSERT INTO nums (id, g, x) VALUES (1, 'a', 1), (2, 'a', 2), (3, 'a', 2), (4, 'b', NULL), (5, 'b', NULL), (6, 'b', 5), (7, NULL, 3), (8, NULL, 5)",
  'CREATE TABLE sales (id INTEGER PRIMARY KEY, g TEXT, v INTEGER)',
  "INSERT INTO sales (id, g, v) VALUES (1, 'a', 10), (2, 'a', 20), (3, 'a', 20), (4, 'a', 30), (5, 'b', 5), (6, 'b', 15)",
  'CREATE TABLE sa (x INTEGER)',
  'INSERT INTO sa (x) VALUES (1), (1), (2), (NULL), (NULL)',
  'CREATE TABLE sb (x INTEGER)',
  'INSERT INTO sb (x) VALUES (2), (3), (NULL)',
  'CREATE TABLE empty (g TEXT, x INTEGER)',
];

function dbTest(name, body, extra = {}) {
  test(`04 ${name}`, () => {
    const db = openDatabase('virtual://db', { vfs: createFaultVfs(), ...extra });
    try {
      for (const sql of SCHEMA) db.exec(sql);
      body(db);
    } finally {
      db.close();
    }
  });
}

function rows(db, sql, params) {
  return db.exec(sql, params).rows;
}

function column(db, sql, index = 0) {
  return rows(db, sql).map((r) => r[index]);
}

function fails(code, fn) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof VaultError, `expected VaultError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code);
    return true;
  });
}

dbTest('a plain CTE can be filtered and referenced more than once', (db) => {
  const filtered = 'WITH hi AS (SELECT g, x FROM nums WHERE x > 2) SELECT g, x FROM hi ORDER BY x, g';
  assert.deepEqual(rows(db, filtered), [[null, 3], ['b', 5], [null, 5]]);
  const twice = 'WITH s AS (SELECT x FROM nums WHERE x IS NOT NULL) SELECT (SELECT COUNT(*) FROM s) AS n, (SELECT MAX(x) FROM s) AS m';
  assert.deepEqual(rows(db, twice), [[6, 5]]);
  const named = db.exec('WITH c (val) AS (SELECT 1) SELECT val FROM c');
  assert.deepEqual([named.columns, named.rows], [['val'], [[1]]]);
});

dbTest('later CTEs in one WITH can build on earlier ones', (db) => {
  const sql = 'WITH a1 AS (SELECT x FROM nums WHERE x IS NOT NULL), a2 AS (SELECT x * 10 AS y FROM a1 WHERE x > 1), '
    + 'a3 AS (SELECT SUM(y) AS total FROM a2) SELECT total FROM a3';
  const result = db.exec(sql);
  assert.deepEqual(result.columns, ['total']);
  assert.deepEqual(result.rows, [[170]]);
});

dbTest('WITH RECURSIVE UNION ALL counts up to a bound', (db) => {
  const sql = 'WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 50) SELECT COUNT(*) AS c, SUM(n) AS s, MAX(n) AS m FROM r';
  assert.deepEqual(rows(db, sql), [[50, 1275, 50]]);
  const dup = 'WITH RECURSIVE r (n, k) AS (SELECT 1, 0 UNION ALL SELECT 1, k + 1 FROM r WHERE k < 3) SELECT n FROM r';
  assert.deepEqual(rows(db, dup), [[1], [1], [1], [1]]);
});

dbTest('WITH RECURSIVE walks a tree and tracks depth', (db) => {
  db.exec('CREATE TABLE nodes (id INTEGER PRIMARY KEY, parent INTEGER)');
  db.exec('INSERT INTO nodes (id, parent) VALUES (1, NULL), (2, 1), (3, 1), (4, 2), (5, 4), (6, 3)');
  const sql = 'WITH RECURSIVE sub (id, depth) AS (SELECT id, 0 FROM nodes WHERE id = 2 UNION ALL '
    + 'SELECT n.id, s.depth + 1 FROM nodes AS n INNER JOIN sub AS s ON n.parent = s.id) SELECT id, depth FROM sub ORDER BY id';
  assert.deepEqual(rows(db, sql), [[2, 0], [4, 1], [5, 2]]);
});

dbTest('recursive UNION de-duplicates against all earlier rows so cycles terminate', (db) => {
  db.exec('CREATE TABLE edges (src INTEGER, dst INTEGER)');
  db.exec('INSERT INTO edges (src, dst) VALUES (1, 2), (2, 3), (3, 1), (3, 4), (5, 6), (6, 5)');
  const reach = (start) => 'WITH RECURSIVE reach (n) AS (SELECT ' + start
    + ' UNION SELECT e.dst FROM reach INNER JOIN edges AS e ON e.src = reach.n) SELECT n FROM reach ORDER BY n';
  assert.deepEqual(column(db, reach(1)), [1, 2, 3, 4]);
  assert.deepEqual(column(db, reach(5)), [5, 6]);
  assert.deepEqual(rows(db, 'WITH RECURSIVE r (n) AS (SELECT 1 UNION SELECT n FROM r) SELECT n FROM r'), [[1]]);
});

dbTest('a recursive CTE column list names its output columns', (db) => {
  const sql = 'WITH RECURSIVE fib (i, a, b) AS (SELECT 1, 0, 1 UNION ALL SELECT i + 1, b, a + b FROM fib WHERE i < 10) SELECT * FROM fib WHERE i = 10';
  const result = db.exec(sql);
  assert.deepEqual(result.columns, ['i', 'a', 'b']);
  assert.deepEqual(result.rows, [[10, 34, 55]]);
});

dbTest('recursion beyond maxRecursionDepth raises INVALID_ARGUMENT', (db) => {
  assert.deepEqual(rows(db, 'WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 10) SELECT COUNT(*) AS c FROM r'), [[10]]);
  fails('INVALID_ARGUMENT', () => db.exec('WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT COUNT(*) AS c FROM r'));
  fails('INVALID_ARGUMENT', () => db.exec('WITH RECURSIVE r (n) AS (SELECT 1 UNION SELECT n + 1 FROM r) SELECT MAX(n) AS m FROM r'));
}, { maxRecursionDepth: 25 });

dbTest('UNION removes duplicates including NULLs while UNION ALL keeps every row', (db) => {
  assert.deepEqual(column(db, 'SELECT x FROM sa UNION SELECT x FROM sb ORDER BY x'), [1, 2, 3, null]);
  assert.equal(rows(db, 'SELECT x FROM sa UNION ALL SELECT x FROM sb').length, 8);
  assert.deepEqual(column(db, 'SELECT x FROM sa UNION ALL SELECT x FROM sb ORDER BY x'), [1, 1, 2, 2, 3, null, null, null]);
});

dbTest('INTERSECT and EXCEPT treat NULL as equal and return distinct rows', (db) => {
  assert.deepEqual(column(db, 'SELECT x FROM sa INTERSECT SELECT x FROM sb ORDER BY x'), [2, null]);
  assert.deepEqual(column(db, 'SELECT x FROM sa EXCEPT SELECT x FROM sb ORDER BY x'), [1]);
  assert.deepEqual(column(db, 'SELECT x FROM sb EXCEPT SELECT x FROM sa ORDER BY x'), [3]);
});

dbTest('set operators share one precedence and associate to the left', (db) => {
  assert.deepEqual(rows(db, 'SELECT 1 AS v UNION SELECT 2 INTERSECT SELECT 3'), []);
  assert.deepEqual(rows(db, 'SELECT 1 AS v EXCEPT SELECT 1 UNION SELECT 1'), [[1]]);
  assert.deepEqual(column(db, 'SELECT 1 AS v UNION SELECT 2 EXCEPT SELECT 1 UNION ALL SELECT 2 ORDER BY v'), [2, 2]);
});

dbTest('set operations with different column counts raise CARDINALITY_ERROR', (db) => {
  fails('CARDINALITY_ERROR', () => db.exec('SELECT 1 AS a, 2 AS b UNION SELECT 1'));
  fails('CARDINALITY_ERROR', () => db.exec('SELECT x FROM sa INTERSECT SELECT x, x FROM sb'));
  fails('CARDINALITY_ERROR', () => db.exec('SELECT x FROM sa EXCEPT SELECT x, 1 FROM sb'));
});

dbTest('aggregates over an empty table return one row without GROUP BY and none with it', (db) => {
  const sql = 'SELECT COUNT(*) AS n, COUNT(x) AS cx, SUM(x) AS s, AVG(x) AS a, MIN(x) AS mn, MAX(x) AS mx FROM empty';
  assert.deepEqual(rows(db, sql), [[0, 0, null, null, null, null]]);
  assert.deepEqual(rows(db, 'SELECT g, COUNT(*) AS n FROM empty GROUP BY g'), []);
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM nums WHERE x > 100'), [[0]]);
});

dbTest('COUNT, COUNT(DISTINCT), SUM, AVG, MIN and MAX ignore NULL inputs', (db) => {
  const sql = 'SELECT COUNT(*) AS n, COUNT(x) AS cx, COUNT(DISTINCT x) AS dx, SUM(x) AS s, AVG(x) AS a, MIN(x) AS mn, MAX(x) AS mx FROM nums';
  const result = db.exec(sql);
  assert.deepEqual(result.columns, ['n', 'cx', 'dx', 's', 'a', 'mn', 'mx']);
  assert.deepEqual(result.rows, [[8, 6, 4, 18, 3, 1, 5]]);
});

dbTest('GROUP BY puts NULL keys in one group and HAVING keeps only TRUE groups', (db) => {
  const sql = 'SELECT g, COUNT(*) AS n, COUNT(DISTINCT x) AS dx, SUM(x) AS s FROM nums GROUP BY g ORDER BY g';
  assert.deepEqual(rows(db, sql), [['a', 3, 2, 5], ['b', 3, 1, 5], [null, 2, 2, 8]]);
  assert.deepEqual(rows(db, 'SELECT g, SUM(x) AS s FROM nums GROUP BY g HAVING SUM(x) > 5'), [[null, 8]]);
  assert.deepEqual(rows(db, 'SELECT g FROM nums GROUP BY g HAVING COUNT(x) < 2'), [['b']]);
  assert.deepEqual(rows(db, 'SELECT x, COUNT(*) AS n FROM nums GROUP BY x HAVING x IS NULL OR x = 2 ORDER BY x'), [[2, 2], [null, 2]]);
});

dbTest('aggregates of only NULLs are NULL and TEXT MIN/MAX use UTF-8 order', (db) => {
  assert.deepEqual(rows(db, 'SELECT SUM(x) AS s, COUNT(x) AS c, AVG(x) AS a, MAX(x) AS m FROM nums WHERE x IS NULL'), [[null, 0, null, null]]);
  assert.deepEqual(rows(db, 'SELECT AVG(x) AS a FROM nums WHERE g IS NULL'), [[4]]);
  db.exec('CREATE TABLE words (w TEXT)');
  for (const w of ['\u{1F600}', 'a', '', 'B', null]) db.exec('INSERT INTO words (w) VALUES (?)', [w]);
  assert.deepEqual(rows(db, 'SELECT MIN(w) AS lo, MAX(w) AS hi, COUNT(w) AS n FROM words'), [['B', '\u{1F600}', 4]]);
});

dbTest('ROW_NUMBER, RANK and DENSE_RANK number rows per partition with ties', (db) => {
  const sql = 'SELECT id, ROW_NUMBER() OVER (PARTITION BY g ORDER BY v, id) AS rn, RANK() OVER (PARTITION BY g ORDER BY v) AS rk, '
    + 'DENSE_RANK() OVER (PARTITION BY g ORDER BY v) AS dr, RANK() OVER (ORDER BY v DESC) AS rd FROM sales ORDER BY id';
  assert.deepEqual(rows(db, sql), [
    [1, 1, 1, 1, 5], [2, 2, 2, 2, 2], [3, 3, 2, 2, 2], [4, 4, 4, 3, 1], [5, 1, 1, 1, 6], [6, 2, 2, 2, 4],
  ]);
});

dbTest('LAG and LEAD read neighbours inside the partition', (db) => {
  const sql = 'SELECT id, LAG(v) OVER (PARTITION BY g ORDER BY id) AS prev, LEAD(v) OVER (PARTITION BY g ORDER BY id) AS next FROM sales ORDER BY id';
  assert.deepEqual(rows(db, sql), [[1, null, 20], [2, 10, 20], [3, 20, 30], [4, 20, null], [5, null, 15], [6, 5, null]]);
});

dbTest('default frame is row-based up to the current row with ORDER BY and the whole partition without it', (db) => {
  const ordered = "SELECT v, s, c FROM (SELECT v, SUM(v) OVER (ORDER BY v) AS s, COUNT(*) OVER (ORDER BY v) AS c FROM sales WHERE g = 'a') AS w "
    + 'ORDER BY v, s';
  assert.deepEqual(rows(db, ordered), [[10, 10, 1], [20, 30, 2], [20, 50, 3], [30, 80, 4]]);
  const whole = 'SELECT id, COUNT(*) OVER (PARTITION BY g) AS n, SUM(v) OVER (PARTITION BY g) AS s, SUM(v) OVER () AS t FROM sales ORDER BY id';
  assert.deepEqual(rows(db, whole), [[1, 4, 80, 100], [2, 4, 80, 100], [3, 4, 80, 100], [4, 4, 80, 100], [5, 2, 20, 100], [6, 2, 20, 100]]);
});

dbTest('explicit ROWS frames honour PRECEDING, FOLLOWING, CURRENT ROW and UNBOUNDED bounds', (db) => {
  const sql = 'SELECT id, SUM(v) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS s1, '
    + 'SUM(v) OVER (ORDER BY id ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) AS s2, '
    + 'COUNT(*) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS c, '
    + 'AVG(v) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS a, '
    + "SUM(v) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS t FROM sales WHERE g = 'a' ORDER BY id";
  assert.deepEqual(rows(db, sql), [[1, 30, 80, 1, 10, 80], [2, 50, 70, 2, 15, 80], [3, 70, 50, 3, 20, 80], [4, 50, 30, 4, 25, 80]]);
  const parted = 'SELECT id, SUM(v) OVER (PARTITION BY g ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS s FROM sales ORDER BY id';
  assert.deepEqual(rows(db, parted), [[1, 10], [2, 30], [3, 40], [4, 50], [5, 5], [6, 20]]);
});

dbTest('ORDER BY puts NULLs last ascending, first descending, unless NULLS FIRST or LAST is given', (db) => {
  db.exec('CREATE TABLE n (id INTEGER PRIMARY KEY, v INTEGER)');
  db.exec('INSERT INTO n (id, v) VALUES (1, 2), (2, NULL), (3, 1)');
  assert.deepEqual(column(db, 'SELECT id FROM n ORDER BY v'), [3, 1, 2]);
  assert.deepEqual(column(db, 'SELECT id FROM n ORDER BY v DESC'), [2, 1, 3]);
  assert.deepEqual(column(db, 'SELECT id FROM n ORDER BY v ASC NULLS FIRST'), [2, 3, 1]);
  assert.deepEqual(column(db, 'SELECT id FROM n ORDER BY v DESC NULLS LAST'), [1, 3, 2]);
});

dbTest('LIMIT and OFFSET slice the ordered result', (db) => {
  assert.deepEqual(column(db, 'SELECT id FROM nums ORDER BY id LIMIT 3'), [1, 2, 3]);
  assert.deepEqual(column(db, 'SELECT id FROM nums ORDER BY id LIMIT 2 OFFSET 5'), [6, 7]);
  assert.deepEqual(column(db, 'SELECT id FROM nums ORDER BY id DESC LIMIT 2 OFFSET 1'), [7, 6]);
  assert.deepEqual(rows(db, 'SELECT id FROM nums ORDER BY id LIMIT 0'), []);
  assert.deepEqual(rows(db, 'SELECT id FROM nums ORDER BY id LIMIT 5 OFFSET 8'), []);
});

dbTest('SELECT DISTINCT collapses duplicate rows and treats NULLs as equal', (db) => {
  assert.deepEqual(column(db, 'SELECT DISTINCT g FROM nums ORDER BY g'), ['a', 'b', null]);
  const pairs = rows(db, 'SELECT DISTINCT g, x FROM nums ORDER BY g, x');
  assert.deepEqual(pairs, [['a', 1], ['a', 2], ['b', 5], ['b', null], [null, 3], [null, 5]]);
  assert.deepEqual(rows(db, 'SELECT DISTINCT x FROM nums WHERE x IS NULL'), [[null]]);
});
