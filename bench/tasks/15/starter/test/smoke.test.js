import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as api from '../src/index.js';
import { createNodeVfs } from '../src/vfs.js';

const { openDatabase, VaultError } = api;
const BIN = fileURLToPath(new URL('../bin/vaultdb.js', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdb-smoke-'));
let dirCount = 0;

after(() => fs.rmSync(root, { recursive: true, force: true }));

function freshDir() {
  dirCount += 1;
  const dir = path.join(root, `db${dirCount}`);
  fs.mkdirSync(dir);
  return dir;
}

function openTemp(t, dir = freshDir()) {
  const db = openDatabase(dir);
  t.after(() => db.close());
  return db;
}

function seed(db) {
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, score REAL)');
  db.exec("INSERT INTO t (id, name, score) VALUES (1, 'ann', 2.5), (2, 'bob', 1.5), (3, 'cy', 3.5)");
}

const ids = db => db.exec('SELECT id FROM t ORDER BY id').rows.map(row => row[0]);

test('the package exports only openDatabase and VaultError', () => {
  assert.deepEqual(Object.keys(api).sort(), ['VaultError', 'openDatabase']);
  const error = new VaultError('TYPE_ERROR', 'bad type', { column: 'x' });
  assert.ok(error instanceof Error);
  assert.deepEqual([error.name, error.code, error.message, error.detail], ['VaultError', 'TYPE_ERROR', 'bad type', { column: 'x' }]);
  assert.equal(new VaultError('IO_ERROR', 'disk').detail, null);
});

test('the node VFS reads, writes, renames and lists flat file names', () => {
  const vfs = createNodeVfs(freshDir());
  const fd = vfs.open('b.bin', 'rwc');
  assert.equal(vfs.write(fd, new TextEncoder().encode('hello world'), 0, 11, 0), 11);
  vfs.sync(fd);
  const out = new Uint8Array(5);
  assert.equal(vfs.read(fd, out, 0, 5, 6), 5);
  assert.equal(new TextDecoder().decode(out), 'world');
  vfs.truncate(fd, 5);
  assert.equal(vfs.size(fd), 5);
  vfs.close(fd);
  vfs.close(vfs.open('a.bin', 'rwct'));
  vfs.rename('b.bin', 'c.bin');
  vfs.syncDir();
  assert.deepEqual(vfs.list(), ['a.bin', 'c.bin']);
  vfs.unlink('a.bin');
  assert.deepEqual([vfs.exists('a.bin'), vfs.exists('c.bin')], [false, true]);
  assert.throws(() => vfs.open('missing.bin', 'r'), { code: 'ENOENT' });
  assert.throws(() => vfs.open('../escape.bin', 'rwc'));
});

test('CREATE TABLE, INSERT and SELECT return rows as arrays', t => {
  const db = openTemp(t);
  seed(db);
  const result = db.exec('SELECT id, name, score FROM t ORDER BY id');
  assert.deepEqual(result.columns, ['id', 'name', 'score']);
  assert.deepEqual(result.rows, [[1, 'ann', 2.5], [2, 'bob', 1.5], [3, 'cy', 3.5]]);
  assert.deepEqual([result.changes, result.lastInsertRowid], [0, null]);
});

test('parameters bind by ? and by $1', t => {
  const db = openTemp(t);
  db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY, label TEXT, flag BOOLEAN, ratio REAL)');
  assert.equal(db.exec('INSERT INTO p (id, label, flag, ratio) VALUES (?, ?, ?, ?)', [7, 'seven', true, 0.25]).changes, 1);
  db.exec('INSERT INTO p (id, label, flag, ratio) VALUES ($1, $2, $3, $4)', [8, null, false, 1.5]);
  assert.deepEqual(db.exec('SELECT label, flag, ratio FROM p WHERE id = $1', [7]).rows, [['seven', true, 0.25]]);
  assert.deepEqual(db.exec('SELECT id FROM p WHERE label IS NULL AND flag = ?', [false]).rows, [[8]]);
});

test('UPDATE and DELETE report changed row counts', t => {
  const db = openTemp(t);
  seed(db);
  assert.equal(db.exec('UPDATE t SET score = score + 1 WHERE score > 2').changes, 2);
  assert.equal(db.exec('DELETE FROM t WHERE id = 2').changes, 1);
  assert.deepEqual(db.exec('SELECT id, score FROM t ORDER BY id').rows, [[1, 3.5], [3, 4.5]]);
});

test('WHERE, ORDER BY and LIMIT shape the result', t => {
  const db = openTemp(t);
  seed(db);
  const rows = db.exec('SELECT name FROM t WHERE score >= 2 ORDER BY score DESC LIMIT 1').rows;
  assert.deepEqual(rows, [['cy']]);
  assert.deepEqual(db.exec('SELECT id FROM t ORDER BY name DESC LIMIT 2').rows, [[3], [2]]);
});

test('explicit BEGIN and COMMIT make writes visible', t => {
  const db = openTemp(t);
  seed(db);
  db.exec('BEGIN');
  db.exec("INSERT INTO t (id, name) VALUES (4, 'dee')");
  db.exec('COMMIT');
  const tx = db.begin();
  tx.exec("INSERT INTO t (id, name) VALUES (5, 'eve')");
  tx.commit();
  assert.equal(tx.status, 'committed');
  assert.deepEqual(ids(db), [1, 2, 3, 4, 5]);
});

test('ROLLBACK discards the transaction', t => {
  const db = openTemp(t);
  seed(db);
  db.exec('BEGIN');
  db.exec('DELETE FROM t');
  db.exec('ROLLBACK');
  const tx = db.begin();
  tx.exec("INSERT INTO t (id, name) VALUES (9, 'zed')");
  tx.rollback();
  assert.equal(tx.status, 'aborted');
  assert.deepEqual(ids(db), [1, 2, 3]);
});

test('ROLLBACK TO undoes work after a SAVEPOINT only', t => {
  const db = openTemp(t);
  seed(db);
  db.exec('BEGIN');
  db.exec("INSERT INTO t (id, name) VALUES (4, 'dee')");
  db.exec('SAVEPOINT s1');
  db.exec("INSERT INTO t (id, name) VALUES (5, 'eve')");
  db.exec('ROLLBACK TO s1');
  db.exec('COMMIT');
  assert.deepEqual(ids(db), [1, 2, 3, 4]);
});

test('committed data survives close and reopen', t => {
  const dir = freshDir();
  const first = openDatabase(dir);
  seed(first);
  first.close();
  assert.throws(() => first.exec('SELECT 1'), { name: 'VaultError', code: 'DATABASE_CLOSED' });
  const db = openTemp(t, dir);
  assert.deepEqual(db.exec('SELECT name FROM t ORDER BY id').rows, [['ann'], ['bob'], ['cy']]);
});

test('primary key and unique violations raise CONSTRAINT_VIOLATION', t => {
  const db = openTemp(t);
  seed(db);
  const violation = { name: 'VaultError', code: 'CONSTRAINT_VIOLATION' };
  assert.throws(() => db.exec("INSERT INTO t (id, name) VALUES (1, 'new')"), violation);
  assert.throws(() => db.exec("INSERT INTO t (id, name) VALUES (4, 'ann')"), violation);
  assert.deepEqual(ids(db), [1, 2, 3]);
});

test('checkpoint moves WAL frames and the integrity check passes', t => {
  const db = openTemp(t);
  seed(db);
  const result = db.checkpoint();
  assert.ok(Number.isInteger(result.framesCheckpointed) && result.framesCheckpointed > 0);
  assert.equal(typeof result.walTruncated, 'boolean');
  assert.deepEqual(db.integrityCheck(), { ok: true, errors: [] });
});

test('stats report page size and active transactions', t => {
  const db = openTemp(t);
  seed(db);
  const tx = db.begin({ readOnly: true });
  const stats = db.stats();
  assert.deepEqual([stats.pageSize, stats.activeTransactions], [4096, 1]);
  assert.ok([stats.pageCount, stats.walFrames, stats.deadVersions].every(Number.isInteger));
  tx.commit();
  assert.equal(db.stats().activeTransactions, 0);
});

test('the command line prints JSON results', () => {
  const run = spawnSync(process.execPath, [BIN, freshDir(), '--json', '-c', 'SELECT 1 AS v'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [{ columns: ['v'], rows: [[1]], changes: 0, lastInsertRowid: null }]);
});
