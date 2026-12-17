import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

// Suite 01: exact value types, strict three-valued logic and scalar expressions. Every test owns a fresh in-memory database.

const MAX = 9007199254740991;

function dbTest(name, body) {
  test(`01 ${name}`, () => {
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

function row(db, sql, params) {
  return rows(db, sql, params)[0];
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

dbTest('INTEGER keeps 53-bit bounds and + / - overflow raises NUMERIC_OVERFLOW', (db) => {
  const result = db.exec('SELECT 9007199254740990 + 1 AS hi, -9007199254740990 - 1 AS lo');
  assert.deepEqual(result.columns, ['hi', 'lo']);
  assert.deepEqual(result.rows, [[MAX, -MAX]]);
  assert.equal(result.lastInsertRowid, null);
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT 9007199254740991 + 1 AS v'));
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT -9007199254740991 - 1 AS v'));
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT ? - ? AS v', [-MAX, 1]));
});

dbTest('INTEGER multiplication overflows while a non-safe JS number parameter binds as REAL', (db) => {
  assert.deepEqual(row(db, 'SELECT 4503599627370495 * 2 AS a, -9007199254740991 * -1 AS b'), [MAX - 1, MAX]);
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT 4503599627370496 * 2 AS v'));
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT ? * ? AS v', [94906267, 94906267]));
  assert.deepEqual(row(db, 'SELECT ? + 1 AS v', [2 ** 53]), [2 ** 53]);
  assert.deepEqual(row(db, 'SELECT -? AS v', [-MAX]), [MAX]);
});

dbTest('INTEGER division truncates toward zero and remainder follows the dividend sign', (db) => {
  const sql = 'SELECT -7 / 2 AS a, 7 / -2 AS b, 7 / 2 AS c, -7 % 2 AS d, 7 % -2 AS e, -8 / 2 AS f, 0 % 5 AS g';
  assert.deepEqual(row(db, sql), [-3, -3, 3, -1, 1, -4, 0]);
  assert.deepEqual(row(db, 'SELECT ? / 2 AS i, ? / 2 AS r', [7, 7.5]), [3, 3.75]);
});

dbTest('division and remainder by zero raise DIVISION_BY_ZERO for INTEGER and REAL', (db) => {
  for (const sql of ['SELECT 1 / 0 AS v', 'SELECT 1 % 0 AS v', 'SELECT 1.0 / 0.0 AS v', 'SELECT 1.5 / 0 AS v', 'SELECT ? / ? AS v']) {
    fails('DIVISION_BY_ZERO', () => db.exec(sql, sql.includes('?') ? [3, 0] : undefined));
  }
});

dbTest('REAL arithmetic widens INTEGER, CAST works and non-finite results raise NUMERIC_OVERFLOW', (db) => {
  assert.deepEqual(row(db, 'SELECT 1 + 0.5 AS a, 7 / 2.0 AS b, 0.25 * 4 AS c, 1 = 1.0 AS d'), [1.5, 3.5, 1, true]);
  const casts = row(db, 'SELECT CAST(1 AS REAL) / 2 AS r, CAST(42 AS TEXT) AS t, CAST(NULL AS INTEGER) AS n');
  assert.deepEqual(casts, [0.5, '42', null]);
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT ? * ? AS v', [1e200, 1e200]));
  fails('NUMERIC_OVERFLOW', () => db.exec('SELECT ? * 10.0 AS v', [1.5e308]));
});

dbTest('negative zero results are normalized to positive zero in output', (db) => {
  const values = row(db, 'SELECT -0.0 AS a, 0.0 * -1.0 AS b, ? AS c, ? * -1.0 AS d, ? AS e', [-0, 0, -0.0]);
  assert.equal(values.length, 5);
  for (const value of values) assert.ok(Object.is(value, 0), `expected +0, got ${Object.is(value, -0) ? '-0' : value}`);
});

dbTest('predicates must be BOOLEAN and incompatible comparisons raise TYPE_ERROR', (db) => {
  seed(db, 'CREATE TABLE nums (x INTEGER)', 'INSERT INTO nums (x) VALUES (1), (2)');
  fails('TYPE_ERROR', () => db.exec('SELECT x FROM nums WHERE x'));
  fails('TYPE_ERROR', () => db.exec('SELECT NOT 1 AS v'));
  fails('TYPE_ERROR', () => db.exec('SELECT 1 AND true AS v'));
  fails('TYPE_ERROR', () => db.exec("SELECT 'a' = 1 AS v"));
  fails('TYPE_ERROR', () => db.exec("SELECT 'a' + 1 AS v"));
  fails('TYPE_ERROR', () => db.exec('SELECT x FROM nums WHERE x = true'));
  assert.deepEqual(rows(db, 'SELECT x FROM nums WHERE x = 2.0'), [[2]]);
});

dbTest('AND / OR / NOT follow the complete three-valued truth table', (db) => {
  seed(db, 'CREATE TABLE tv (id INTEGER, p BOOLEAN, q BOOLEAN)');
  const vals = ['true', 'false', 'NULL'];
  let id = 0;
  const tuples = [];
  for (const p of vals) for (const q of vals) tuples.push(`(${++id}, ${p}, ${q})`);
  db.exec(`INSERT INTO tv (id, p, q) VALUES ${tuples.join(', ')}`);
  const got = rows(db, 'SELECT p AND q AS a, p OR q AS o, NOT p AS n FROM tv ORDER BY id');
  const T = true;
  const F = false;
  const N = null;
  assert.deepEqual(got.map((r) => r[0]), [T, F, N, F, F, F, N, F, N]);
  assert.deepEqual(got.map((r) => r[1]), [T, T, T, T, F, N, T, N, N]);
  assert.deepEqual(got.map((r) => r[2]), [F, F, F, T, T, T, N, N, N]);
});

dbTest('WHERE keeps only TRUE rows, so NULL predicates drop rows on both sides of NOT', (db) => {
  seed(db, 'CREATE TABLE tv (id INTEGER, p BOOLEAN, x INTEGER)');
  db.exec('INSERT INTO tv (id, p, x) VALUES (1, true, 5), (2, false, NULL), (3, NULL, 7)');
  assert.deepEqual(rows(db, 'SELECT id FROM tv WHERE p ORDER BY id'), [[1]]);
  assert.deepEqual(rows(db, 'SELECT id FROM tv WHERE NOT p ORDER BY id'), [[2]]);
  assert.deepEqual(rows(db, 'SELECT id FROM tv WHERE x > 1 OR x <= 1 ORDER BY id'), [[1], [3]]);
  assert.deepEqual(rows(db, 'SELECT id FROM tv WHERE x = NULL OR x <> NULL ORDER BY id'), []);
});

dbTest('IS [NOT] NULL and IS [NOT] DISTINCT FROM treat NULL as a comparable value', (db) => {
  const sql = 'SELECT NULL IS DISTINCT FROM NULL AS a, 1 IS DISTINCT FROM NULL AS b, 1 IS NOT DISTINCT FROM 1 AS c, '
    + 'NULL IS NOT DISTINCT FROM NULL AS d, 2 IS DISTINCT FROM 2.0 AS e, NULL IS NULL AS f, 0 IS NOT NULL AS g, NULL = NULL AS h';
  assert.deepEqual(row(db, sql), [false, true, true, true, false, true, true, null]);
});

dbTest('IN and NOT IN lists return UNKNOWN when only a NULL could match', (db) => {
  const sql = 'SELECT 1 IN (1, NULL) AS a, 2 IN (1, NULL) AS b, 2 NOT IN (1, NULL) AS c, 1 NOT IN (1, NULL) AS d, '
    + '3 NOT IN (1, 2) AS e, NULL IN (1, 2) AS f, 2 IN (1, 2.0) AS g';
  assert.deepEqual(row(db, sql), [true, null, null, false, true, null, true]);
  seed(db, 'CREATE TABLE t (x INTEGER)', 'INSERT INTO t (x) VALUES (1), (2), (NULL)');
  assert.deepEqual(rows(db, 'SELECT x FROM t WHERE x NOT IN (2, NULL)'), []);
});

dbTest('empty IN list is FALSE and empty NOT IN list is TRUE', (db) => {
  assert.deepEqual(row(db, 'SELECT 1 IN () AS a, 1 NOT IN () AS b'), [false, true]);
  seed(db, 'CREATE TABLE t (x INTEGER)', 'INSERT INTO t (x) VALUES (1), (2)');
  assert.deepEqual(rows(db, 'SELECT x FROM t WHERE x NOT IN () ORDER BY x'), [[1], [2]]);
});

dbTest('CASE evaluates lazily and falls through UNKNOWN conditions', (db) => {
  const sql = 'SELECT CASE WHEN true THEN 1 ELSE 1 / 0 END AS a, CASE WHEN NULL THEN 1 ELSE 2 END AS b, '
    + "CASE WHEN 1 > 2 THEN 'x' END AS c, CASE WHEN false THEN 1 / 0 WHEN 2 > 1 THEN 7 ELSE 9 END AS d";
  assert.deepEqual(row(db, sql), [1, 2, null, 7]);
  fails('DIVISION_BY_ZERO', () => db.exec('SELECT CASE WHEN false THEN 1 ELSE 1 / 0 END AS v'));
});

dbTest('COALESCE short-circuits and NULLIF returns NULL only on equality', (db) => {
  const sql = 'SELECT COALESCE(NULL, 2, 1 / 0) AS a, COALESCE(NULL, NULL) AS b, NULLIF(1, 1) AS c, NULLIF(1, 2) AS d, NULLIF(NULL, 1) AS e';
  assert.deepEqual(row(db, sql), [2, null, null, 1, null]);
  fails('DIVISION_BY_ZERO', () => db.exec('SELECT COALESCE(NULL, 1 / 0, 2) AS v'));
});

dbTest('LIKE matches % and _ case-sensitively; ESCAPE must be exactly one character', (db) => {
  const sql = "SELECT 'abc' LIKE 'a_c' AS a, 'abc' LIKE 'a%' AS b, 'ABC' LIKE 'abc' AS c, NULL LIKE 'a%' AS d, "
    + "'a%c' LIKE 'a!%c' ESCAPE '!' AS e, 'abc' LIKE 'a!%c' ESCAPE '!' AS f, 'a_' LIKE '%!_' ESCAPE '!' AS g, 'abc' NOT LIKE 'b%' AS h";
  assert.deepEqual(row(db, sql), [true, true, false, null, true, false, true, true]);
  fails('INVALID_ARGUMENT', () => db.exec("SELECT 'abc' LIKE 'a%' ESCAPE '!!' AS v"));
  fails('INVALID_ARGUMENT', () => db.exec("SELECT 'abc' LIKE 'a%' ESCAPE '' AS v"));
});

dbTest('BETWEEN is inclusive and follows three-valued logic', (db) => {
  const sql = 'SELECT 5 BETWEEN 1 AND 5 AS a, 0 BETWEEN 1 AND 5 AS b, 5 NOT BETWEEN 1 AND 4 AS c, '
    + "NULL BETWEEN 1 AND 2 AS d, 3 BETWEEN 1 AND NULL AS e, 0 BETWEEN 1 AND NULL AS f, 'b' BETWEEN 'a' AND 'c' AS g";
  assert.deepEqual(row(db, sql), [true, false, true, null, null, false, true]);
});

dbTest('concatenation, ABS and LENGTH propagate NULL', (db) => {
  const sql = "SELECT 'ab' || 'cd' AS a, 'a' || NULL AS b, ABS(-5) AS c, ABS(-2.5) AS d, ABS(NULL) AS e, LENGTH('hello') AS f, "
    + "LENGTH('') AS g, LENGTH(NULL) AS h, ABS(-9007199254740991) AS i";
  assert.deepEqual(row(db, sql), ['abcd', null, 5, 2.5, null, 5, 0, null, MAX]);
});

dbTest('TEXT compares by UTF-8 bytes, so U+E000 sorts before a supplementary-plane emoji', (db) => {
  const pua = '';
  const emoji = '\u{1F600}';
  assert.deepEqual(row(db, 'SELECT ? < ? AS a, ? > ? AS b', [pua, emoji, pua, emoji]), [true, false]);
  assert.deepEqual(row(db, "SELECT 'B' < 'a' AS a, 'a' < 'ab' AS b, 'Z' = 'z' AS c"), [true, true, false]);
  seed(db, 'CREATE TABLE words (w TEXT)');
  for (const w of [emoji, 'b', pua, 'B', 'é', 'a']) db.exec('INSERT INTO words (w) VALUES (?)', [w]);
  assert.deepEqual(rows(db, 'SELECT w FROM words ORDER BY w').map((r) => r[0]), ['B', 'a', 'b', 'é', pua, emoji]);
});

dbTest('positional ? and numbered $n parameters bind by type; mixing styles is a SYNTAX_ERROR', (db) => {
  const typed = db.exec('SELECT ? + ? AS s, ? || ? AS t, NOT ? AS b, ? IS NULL AS n', [1, 2, 'x', 'y', true, null]);
  assert.deepEqual(typed.columns, ['s', 't', 'b', 'n']);
  assert.deepEqual(typed.rows, [[3, 'xy', false, true]]);
  assert.deepEqual(row(db, 'SELECT $2 - $1 AS d, $1 * $1 AS sq', [3, 10]), [7, 9]);
  fails('SYNTAX_ERROR', () => db.exec('SELECT ? + $1 AS v', [1]));
});

dbTest('unsupported JS parameter values raise TYPE_ERROR and non-finite numbers raise NUMERIC_OVERFLOW', (db) => {
  for (const bad of [undefined, 10n, {}, [1], () => 1]) fails('TYPE_ERROR', () => db.exec('SELECT ? AS v', [bad]));
  for (const bad of [NaN, Infinity, -Infinity]) fails('NUMERIC_OVERFLOW', () => db.exec('SELECT ? AS v', [bad]));
});
