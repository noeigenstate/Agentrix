import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

// Suite 03: the five join kinds, ON versus WHERE, NULL join keys, and correlated / uncorrelated subqueries.

const SCHEMA = [
  'CREATE TABLE dept (id INTEGER PRIMARY KEY, name TEXT)',
  "INSERT INTO dept (id, name) VALUES (1, 'eng'), (2, 'ops'), (3, 'hr')",
  'CREATE TABLE emp (id INTEGER PRIMARY KEY, name TEXT, dept_id INTEGER, salary INTEGER)',
  "INSERT INTO emp (id, name, dept_id, salary) VALUES (1, 'ann', 1, 100), (2, 'bob', 1, 80), (3, 'cid', 2, 90), (4, 'dan', NULL, 70)",
  'CREATE TABLE proj (id INTEGER PRIMARY KEY, emp_id INTEGER, title TEXT)',
  "INSERT INTO proj (id, emp_id, title) VALUES (1, 1, 'x'), (2, 3, 'y'), (3, 3, 'z')",
  'CREATE TABLE nothing (k INTEGER)',
];

function dbTest(name, body) {
  test(`03 ${name}`, () => {
    const db = openDatabase('virtual://db', { vfs: createFaultVfs() });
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

function fails(code, fn) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof VaultError, `expected VaultError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code);
    return true;
  });
}

dbTest('INNER JOIN keeps only matching pairs', (db) => {
  const result = db.exec('SELECT e.name AS e, d.name AS d FROM emp AS e INNER JOIN dept AS d ON e.dept_id = d.id ORDER BY e.id');
  assert.deepEqual(result.columns, ['e', 'd']);
  assert.deepEqual(result.rows, [['ann', 'eng'], ['bob', 'eng'], ['cid', 'ops']]);
});

dbTest('LEFT JOIN pads unmatched left rows, including a NULL key, with NULL', (db) => {
  const sql = 'SELECT e.name AS e, d.name AS d FROM emp AS e LEFT JOIN dept AS d ON e.dept_id = d.id ORDER BY e.id';
  assert.deepEqual(rows(db, sql), [['ann', 'eng'], ['bob', 'eng'], ['cid', 'ops'], ['dan', null]]);
});

dbTest('RIGHT JOIN pads unmatched right rows with NULL', (db) => {
  const sql = 'SELECT d.name AS d, e.name AS e FROM emp AS e RIGHT JOIN dept AS d ON e.dept_id = d.id ORDER BY d.id, e.id';
  assert.deepEqual(rows(db, sql), [['eng', 'ann'], ['eng', 'bob'], ['ops', 'cid'], ['hr', null]]);
});

dbTest('FULL OUTER JOIN keeps unmatched rows from both sides', (db) => {
  const sql = 'SELECT e.name AS e, d.name AS d FROM emp AS e FULL OUTER JOIN dept AS d ON e.dept_id = d.id ORDER BY e.id, d.id';
  assert.deepEqual(rows(db, sql), [['ann', 'eng'], ['bob', 'eng'], ['cid', 'ops'], ['dan', null], [null, 'hr']]);
});

dbTest('CROSS JOIN builds the full product and any join with an empty table behaves accordingly', (db) => {
  const product = rows(db, 'SELECT d.id AS d, p.id AS p FROM dept AS d CROSS JOIN proj AS p ORDER BY d.id, p.id');
  assert.equal(product.length, 9);
  assert.deepEqual(product.slice(0, 4), [[1, 1], [1, 2], [1, 3], [2, 1]]);
  assert.deepEqual(rows(db, 'SELECT d.id FROM dept AS d CROSS JOIN nothing AS n'), []);
  assert.deepEqual(rows(db, 'SELECT d.id FROM dept AS d INNER JOIN nothing AS n ON n.k = d.id'), []);
  assert.deepEqual(rows(db, 'SELECT d.id AS d, n.k AS k FROM dept AS d LEFT JOIN nothing AS n ON n.k = d.id ORDER BY d.id'), [[1, null], [2, null], [3, null]]);
  assert.deepEqual(rows(db, 'SELECT n.k AS k, d.id AS d FROM nothing AS n LEFT JOIN dept AS d ON n.k = d.id'), []);
});

dbTest('a filter in ON keeps outer rows while the same filter in WHERE drops them', (db) => {
  const on = "SELECT e.name AS e, d.name AS d FROM emp AS e LEFT JOIN dept AS d ON e.dept_id = d.id AND d.name = 'eng' ORDER BY e.id";
  assert.deepEqual(rows(db, on), [['ann', 'eng'], ['bob', 'eng'], ['cid', null], ['dan', null]]);
  const where = "SELECT e.name AS e, d.name AS d FROM emp AS e LEFT JOIN dept AS d ON e.dept_id = d.id WHERE d.name = 'eng' ORDER BY e.id";
  assert.deepEqual(rows(db, where), [['ann', 'eng'], ['bob', 'eng']]);
  const isNull = 'SELECT e.name AS e FROM emp AS e LEFT JOIN dept AS d ON e.dept_id = d.id WHERE d.id IS NULL';
  assert.deepEqual(rows(db, isNull), [['dan']]);
});

dbTest('NULL join keys never match with = but do with IS NOT DISTINCT FROM', (db) => {
  for (const sql of ['CREATE TABLE l (k INTEGER, tag TEXT)', 'CREATE TABLE r (k INTEGER, tag TEXT)']) db.exec(sql);
  db.exec("INSERT INTO l (k, tag) VALUES (1, 'l1'), (NULL, 'ln')");
  db.exec("INSERT INTO r (k, tag) VALUES (1, 'r1'), (NULL, 'rn')");
  assert.deepEqual(rows(db, 'SELECT l.tag AS a, r.tag AS b FROM l INNER JOIN r ON l.k = r.k'), [['l1', 'r1']]);
  const full = rows(db, 'SELECT l.tag AS a, r.tag AS b FROM l FULL OUTER JOIN r ON l.k = r.k ORDER BY l.tag, r.tag');
  assert.deepEqual(full, [['l1', 'r1'], ['ln', null], [null, 'rn']]);
  const same = rows(db, 'SELECT l.tag AS a, r.tag AS b FROM l INNER JOIN r ON l.k IS NOT DISTINCT FROM r.k ORDER BY l.tag');
  assert.deepEqual(same, [['l1', 'r1'], ['ln', 'rn']]);
});

dbTest('three tables join in one query', (db) => {
  const sql = 'SELECT e.name AS e, d.name AS d, p.title AS t FROM emp AS e INNER JOIN dept AS d ON e.dept_id = d.id '
    + 'INNER JOIN proj AS p ON p.emp_id = e.id ORDER BY p.id';
  assert.deepEqual(rows(db, sql), [['ann', 'eng', 'x'], ['cid', 'ops', 'y'], ['cid', 'ops', 'z']]);
  const outer = 'SELECT e.name AS e, p.title AS t FROM dept AS d LEFT JOIN emp AS e ON e.dept_id = d.id '
    + 'LEFT JOIN proj AS p ON p.emp_id = e.id WHERE d.id = 1 ORDER BY e.id, p.id';
  assert.deepEqual(rows(db, outer), [['ann', 'x'], ['bob', null]]);
});

dbTest('a table joins to itself through aliases', (db) => {
  db.exec('CREATE TABLE staff (id INTEGER PRIMARY KEY, name TEXT, boss INTEGER)');
  db.exec("INSERT INTO staff (id, name, boss) VALUES (1, 'a', NULL), (2, 'b', 1), (3, 'c', 1), (4, 'd', 2)");
  const sql = 'SELECT s.name AS who, b.name AS boss FROM staff AS s LEFT JOIN staff AS b ON s.boss = b.id ORDER BY s.id';
  assert.deepEqual(rows(db, sql), [['a', null], ['b', 'a'], ['c', 'a'], ['d', 'b']]);
  const peers = 'SELECT x.name AS x, y.name AS y FROM staff AS x INNER JOIN staff AS y ON x.boss = y.boss AND x.id < y.id';
  assert.deepEqual(rows(db, peers), [['b', 'c']]);
});

dbTest('uncorrelated IN / NOT IN subqueries follow three-valued logic', (db) => {
  const inSql = "SELECT name FROM emp WHERE dept_id IN (SELECT id FROM dept WHERE name <> 'hr') ORDER BY id";
  assert.deepEqual(rows(db, inSql), [['ann'], ['bob'], ['cid']]);
  const notIn = "SELECT name FROM emp WHERE dept_id NOT IN (SELECT id FROM dept WHERE name = 'ops') ORDER BY id";
  assert.deepEqual(rows(db, notIn), [['ann'], ['bob']]);
  assert.deepEqual(rows(db, 'SELECT id FROM dept WHERE id NOT IN (SELECT dept_id FROM emp)'), []);
  assert.deepEqual(rows(db, 'SELECT id FROM dept WHERE id NOT IN (SELECT dept_id FROM emp WHERE dept_id IS NOT NULL)'), [[3]]);
  assert.deepEqual(rows(db, 'SELECT id FROM dept WHERE id NOT IN (SELECT k FROM nothing) ORDER BY id'), [[1], [2], [3]]);
});

dbTest('correlated IN / NOT IN subqueries are evaluated per outer row', (db) => {
  const inSql = 'SELECT d.name FROM dept AS d WHERE d.id IN (SELECT e.dept_id FROM emp AS e WHERE e.salary > 85 AND e.dept_id = d.id) ORDER BY d.id';
  assert.deepEqual(rows(db, inSql), [['eng'], ['ops']]);
  const notIn = "SELECT e.name FROM emp AS e WHERE 'x' NOT IN (SELECT p.title FROM proj AS p WHERE p.emp_id = e.id) ORDER BY e.id";
  assert.deepEqual(rows(db, notIn), [['bob'], ['cid'], ['dan']]);
});

dbTest('EXISTS and NOT EXISTS test for correlated rows', (db) => {
  const exists = 'SELECT d.name FROM dept AS d WHERE EXISTS (SELECT e.id FROM emp AS e WHERE e.dept_id = d.id) ORDER BY d.id';
  assert.deepEqual(rows(db, exists), [['eng'], ['ops']]);
  const missing = 'SELECT d.name FROM dept AS d WHERE NOT EXISTS (SELECT e.id FROM emp AS e WHERE e.dept_id = d.id)';
  assert.deepEqual(rows(db, missing), [['hr']]);
  assert.deepEqual(rows(db, 'SELECT id FROM dept WHERE EXISTS (SELECT k FROM nothing)'), []);
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM dept WHERE NOT EXISTS (SELECT k FROM nothing)'), [[3]]);
});

dbTest('a scalar subquery yields its single value or NULL when it returns no row', (db) => {
  const sql = 'SELECT (SELECT name FROM dept WHERE id = 2) AS hit, (SELECT name FROM dept WHERE id = 99) AS miss, (SELECT k FROM nothing) AS none';
  assert.deepEqual(rows(db, sql), [['ops', null, null]]);
  assert.deepEqual(rows(db, 'SELECT name FROM emp WHERE salary = (SELECT MAX(salary) FROM emp)'), [['ann']]);
});

dbTest('a scalar subquery returning more than one row raises CARDINALITY_ERROR', (db) => {
  fails('CARDINALITY_ERROR', () => db.exec('SELECT (SELECT name FROM dept) AS v'));
  fails('CARDINALITY_ERROR', () => db.exec('SELECT id FROM emp WHERE dept_id = (SELECT id FROM dept)'));
  fails('CARDINALITY_ERROR', () => db.exec('SELECT d.id, (SELECT e.id FROM emp AS e WHERE e.dept_id = d.id) AS e FROM dept AS d'));
});

dbTest('a correlated scalar subquery in SELECT is computed per row', (db) => {
  const sql = 'SELECT d.name AS d, (SELECT COUNT(*) FROM emp AS e WHERE e.dept_id = d.id) AS n, '
    + '(SELECT MAX(e.salary) FROM emp AS e WHERE e.dept_id = d.id) AS top FROM dept AS d ORDER BY d.id';
  const result = db.exec(sql);
  assert.deepEqual(result.columns, ['d', 'n', 'top']);
  assert.deepEqual(result.rows, [['eng', 2, 100], ['ops', 1, 90], ['hr', 0, null]]);
});

dbTest('a correlated scalar subquery in WHERE filters with three-valued logic', (db) => {
  const sql = 'SELECT e.name FROM emp AS e WHERE e.salary > (SELECT AVG(x.salary) FROM emp AS x WHERE x.dept_id = e.dept_id) ORDER BY e.id';
  assert.deepEqual(rows(db, sql), [['ann']]);
  const lowest = 'SELECT e.name FROM emp AS e WHERE e.salary <= (SELECT MIN(x.salary) FROM emp AS x WHERE x.dept_id = e.dept_id) ORDER BY e.id';
  assert.deepEqual(rows(db, lowest), [['bob'], ['cid']]);
});

dbTest('a derived table is queried through its alias', (db) => {
  const sql = 'SELECT sub.dept_id AS dept_id, sub.total AS total FROM (SELECT dept_id, SUM(salary) AS total FROM emp GROUP BY dept_id) AS sub '
    + 'WHERE sub.total > 85 ORDER BY sub.dept_id';
  const result = db.exec(sql);
  assert.deepEqual(result.columns, ['dept_id', 'total']);
  assert.deepEqual(result.rows, [[1, 180], [2, 90]]);
  const joined = 'SELECT d.name AS d, s.n AS n FROM dept AS d INNER JOIN (SELECT emp_id, COUNT(*) AS n FROM proj GROUP BY emp_id) AS s '
    + 'ON s.emp_id = d.id ORDER BY d.id';
  assert.deepEqual(rows(db, joined), [['eng', 1], ['hr', 2]]);
});

dbTest('ambiguous or unknown column references raise CATALOG_ERROR', (db) => {
  fails('CATALOG_ERROR', () => db.exec('SELECT id FROM emp INNER JOIN dept ON emp.dept_id = dept.id'));
  fails('CATALOG_ERROR', () => db.exec('SELECT name FROM emp AS e CROSS JOIN dept AS d'));
  fails('CATALOG_ERROR', () => db.exec('SELECT e.nope FROM emp AS e'));
  fails('CATALOG_ERROR', () => db.exec('SELECT x.id FROM emp AS e'));
  fails('CATALOG_ERROR', () => db.exec('SELECT id FROM ghost'));
  assert.deepEqual(rows(db, 'SELECT emp.id AS id FROM emp INNER JOIN dept ON emp.dept_id = dept.id WHERE dept.id = 2'), [[3]]);
});
