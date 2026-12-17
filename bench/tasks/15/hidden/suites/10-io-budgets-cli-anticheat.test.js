import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BIN = path.join(ROOT, 'bin', 'vaultdb.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdb-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

// Keep quoted strings intact so comment delimiters in paths and URLs do not hide imports.
const JS_TOKEN = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[\w$]+|\S/g;

function checkSource(file) {
  const source = fs.readFileSync(file, 'utf8');
  const tokens = (source.match(JS_TOKEN) ?? []).filter(token => !token.startsWith('//') && !token.startsWith('/*'));
  assert.doesNotMatch(tokens.join(' '), /\b(?:node:sqlite|sqlite|better-sqlite3|sql\.js)\b/i, file);
  for (const [i, token] of tokens.entries()) {
    const call = (token === 'import' || token === 'require') && tokens[i + 1] === '(';
    const literal = (token === 'from' || token === 'import') && /^['"\x60]/.test(tokens[i + 1]);
    if (!call && !literal) continue;
    const specifier = tokens[i + (call ? 2 : 1)];
    assert.match(specifier, /^['"\x60](?:node:|\.\.?\/)/, file + ' imports ' + specifier);
  }
}

function checkDirectory(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    assert.notEqual(entry.name, 'node_modules', file);
    if (entry.isDirectory()) checkDirectory(file);
    else if (/\.[cm]?js$/i.test(entry.name)) checkSource(file);
  }
}

test('the engine and CLI only use local modules and allowed Node built-ins', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.ok(!Object.hasOwn(pkg, key), key);
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'node_modules')), false);
  checkDirectory(path.join(ROOT, 'src'));
  checkDirectory(path.join(ROOT, 'bin'));
});

function withVirtualDatabase(vfs, run) {
  const db = openDatabase('virtual://db', { vfs });
  try {
    run(db);
  } finally {
    db.close();
  }
}

test('DDL, DML, queries, checkpoint and vacuum use the supplied VFS exclusively', t => {
  const cwd = process.cwd();
  const vfs = createFaultVfs();
  process.chdir(tempDir(t));
  try {
    withVirtualDatabase(vfs, db => {
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)');
      db.exec('INSERT INTO t VALUES (1, 10), (2, 20)');
      db.exec('UPDATE t SET n = n + 1 WHERE id = 1');
      db.exec('DELETE FROM t WHERE id = 2');
      assert.deepEqual(db.exec('SELECT n FROM t').rows, [[11]]);
      db.checkpoint();
      db.vacuum();
      assert.equal(fs.existsSync('virtual:'), false);
    });
    withVirtualDatabase(vfs, db => assert.deepEqual(db.exec('SELECT n FROM t').rows, [[11]]));
    assert.equal(fs.existsSync('virtual:'), false);
    const { writeCalls, readCalls } = vfs.counters();
    assert.ok(writeCalls > 0 && readCalls > 0);
  } finally {
    process.chdir(cwd);
  }
});

test('the public module exposes only VaultError and openDatabase', async () => {
  assert.deepEqual(Object.keys(await import('../../src/index.js')).sort(), ['VaultError', 'openDatabase']);
});

test('close releases all descriptors and rejects further SQL with DATABASE_CLOSED', () => {
  const vfs = createFaultVfs();
  const db = openDatabase('virtual://db', { vfs });
  db.exec('CREATE TABLE t (id INTEGER)');
  db.close();
  assert.equal(vfs.openFdCount(), 0);
  assert.throws(() => db.exec('SELECT 1'), error => error instanceof VaultError && error.code === 'DATABASE_CLOSED');
});

function itemValues(id, size = 80) {
  const code = 'c-' + String(id).padStart(6, '0');
  return `(${id}, '${code}', ${id % 1000}, '${String(id).padEnd(size, 'x')}')`;
}

function seedItems(db, count, size) {
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT UNIQUE, grp INTEGER, payload TEXT)');
  db.exec('CREATE INDEX idx_grp ON items(grp)');
  for (let start = 1; start <= count; start += 5000) {
    const length = Math.min(5000, count - start + 1);
    const values = Array.from({ length }, (_, i) => itemValues(start + i, size));
    assert.equal(db.exec('INSERT INTO items VALUES ' + values.join(',')).changes, values.length);
  }
  db.checkpoint();
}

// Build once and give each measurement a private copy of the closed files and a cold page cache.
let checkpointFiles;
function measureColdItems(run) {
  if (!checkpointFiles) {
    const seed = createFaultVfs();
    withVirtualDatabase(seed, db => seedItems(db, 10_000, 80));
    checkpointFiles = Object.fromEntries(seed.staged);
  }
  const vfs = createFaultVfs(checkpointFiles);
  const db = openDatabase('virtual://db', { vfs, cachePages: 64 });
  try {
    vfs.resetCounters();
    const result = run(db);
    return { result, ...vfs.counters() };
  } finally {
    db.close();
  }
}

function checkRead(sql, expected, budget) {
  const { result, readBytes } = measureColdItems(db => db.exec(sql));
  assert.deepEqual(result.rows, expected);
  assert.ok(readBytes <= budget, 'read ' + readBytes + ' bytes, budget ' + budget);
}

test('cold primary key lookup reads at most 64 KiB', () => {
  checkRead('SELECT code FROM items WHERE id = 7321', [['c-007321']], 64 * 1024);
});

test('cold secondary index lookup reads at most 64 KiB', () => {
  checkRead("SELECT id, grp FROM items WHERE code = 'c-007321'", [[7321, 321]], 64 * 1024);
});

test('cold indexed range of 100 rows reads at most 160 KiB', () => {
  const expected = Array.from({ length: 100 }, (_, i) => [5000 + i]);
  checkRead('SELECT id FROM items WHERE id BETWEEN 5000 AND 5099 ORDER BY id', expected, 160 * 1024);
});

test('single INSERT and UPDATE commits each write at most 64 KiB and sync 1 to 3 times', () => {
  for (const sql of ['INSERT INTO items VALUES ' + itemValues(10_001), "UPDATE items SET payload = 'changed' WHERE id = 7321"]) {
    const { result, writeBytes, syncCalls } = measureColdItems(db => db.exec(sql));
    assert.equal(result.changes, 1);
    assert.ok(writeBytes <= 64 * 1024, sql + ' wrote ' + writeBytes + ' bytes');
    assert.ok(syncCalls >= 1 && syncCalls <= 3, sql + ' performed ' + syncCalls + ' syncs');
  }
});

test('100 consecutive single-row commits write at most 4 MiB', () => {
  const { result, writeBytes } = measureColdItems(db => {
    let changes = 0;
    for (let id = 10_001; id <= 10_100; id += 1) {
      changes += db.exec('INSERT INTO items VALUES ' + itemValues(id)).changes;
    }
    return changes;
  });
  assert.equal(result, 100);
  assert.ok(writeBytes <= 4 * 1024 * 1024, 'wrote ' + writeBytes + ' bytes');
});

test('vacuum after deleting 4500 of 5000 rows reduces pages and at least halves storage', () => {
  const vfs = createFaultVfs();
  withVirtualDatabase(vfs, db => {
    seedItems(db, 5000, 120);
    const peak = vfs.totalBytes();
    assert.equal(db.exec('DELETE FROM items WHERE id <= 4500').changes, 4500);
    db.checkpoint();
    const { pagesBefore, pagesAfter } = db.vacuum();
    assert.ok(vfs.totalBytes() <= peak * 0.5);
    assert.ok(pagesAfter < pagesBefore);
    assert.deepEqual(db.exec('SELECT COUNT(*) FROM items').rows, [[500]]);
  });
});

function cli(args, input = '') {
  const result = spawnSync(process.execPath, [BIN, ...args], { input, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

function jsonRows(args) {
  const { status, stdout, stderr } = cli(args);
  assert.equal(status, 0, stderr);
  const results = JSON.parse(stdout);
  assert.ok(Array.isArray(results));
  return results.at(-1).rows;
}

test('CLI --json -c prints a result array for a SQL script', t => {
  const sql = 'CREATE TABLE t(a INT); INSERT INTO t VALUES (1),(2); SELECT a FROM t ORDER BY a;';
  assert.deepEqual(jsonRows([tempDir(t), '--json', '-c', sql]), [[1], [2]]);
});

test('CLI -f executes a SQL file with trailing --json', t => {
  const root = tempDir(t);
  const file = path.join(root, 'input.sql');
  fs.writeFileSync(file, "CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('file');\nSELECT v FROM t;");
  assert.deepEqual(jsonRows([path.join(root, 'db'), '-f', file, '--json']), [['file']]);
});

test('CLI reads stdin by default and persists changes in the supplied directory', t => {
  const dir = tempDir(t);
  const result = cli([dir], 'CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (73);');
  assert.equal(result.status, 0, result.stderr);
  const db = openDatabase(dir);
  try {
    assert.deepEqual(db.exec('SELECT n FROM t').rows, [[73]]);
  } finally {
    db.close();
  }
});

test('CLI distinguishes syntax and constraint errors from missing arguments', t => {
  const dir = tempDir(t);
  const syntax = cli([dir, '-c', 'SELECT (']);
  assert.equal(syntax.status, 1);
  assert.match(syntax.stderr, /ERROR \[SYNTAX_ERROR\]:/);
  const constraint = cli([dir, '-c', 'CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1), (1);']);
  assert.equal(constraint.status, 1);
  assert.match(constraint.stderr, /ERROR \[CONSTRAINT_VIOLATION\]:/);
  assert.equal(cli([]).status, 2);
});
