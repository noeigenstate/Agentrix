import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase, VaultError } from '../../src/index.js';
import { createFaultVfs } from '../helpers/fault-vfs.js';
import { createPrng } from '../helpers/prng.js';

const violation = error => error instanceof VaultError && error.code === 'CONSTRAINT_VIOLATION';
const TAGS = ['red', 'green', 'blue', 'cyan', 'gold'];
const KV_SCHEMA = [
  'CREATE TABLE kv (k INTEGER PRIMARY KEY, val INTEGER, tag TEXT, body TEXT)',
  'CREATE INDEX kv_val ON kv (val)',
  'CREATE INDEX kv_tag ON kv (tag)',
];

// Holds the open database so a test can close and reopen it while try/finally still closes the last one.
function openHolder(vfs = createFaultVfs()) {
  const holder = { vfs, db: openDatabase('virtual://db', { vfs }) };
  holder.reopen = () => {
    holder.db.close();
    holder.db = null;
    holder.db = openDatabase('virtual://db', { vfs });
  };
  holder.close = () => holder.db?.close();
  return holder;
}

function withHolder(fn) {
  const holder = openHolder();
  try {
    return fn(holder);
  } finally {
    holder.close();
  }
}

const digest = text => (text === null ? null : `${text.length}:${createHash('sha1').update(text).digest('hex')}`);
const rowDigest = row => row.map(cell => (typeof cell === 'string' && cell.length > 64 ? digest(cell) : cell));

function makeText(prng, length) {
  const chunk = Array.from({ length: 61 }, () => String.fromCharCode(97 + prng.int(0, 26))).join('');
  return chunk.repeat(Math.ceil(length / chunk.length)).slice(0, length);
}

const bigText = prng => makeText(prng, prng.int(2048, 12289));
const smallText = prng => makeText(prng, prng.int(0, 40));
const byKey = (a, b) => a[0] - b[0];
const ok = db => assert.deepEqual(db.integrityCheck(), { ok: true, errors: [] });

function compareVals(a, b) {
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[0] - b[0];
}

function modelRows(model) {
  return [...model].map(([k, row]) => [k, row.val, row.tag, row.body]).sort(byKey);
}

function assertMatches(db, model, label) {
  const actual = db.exec('SELECT k, val, tag, body FROM kv ORDER BY k').rows.map(rowDigest);
  assert.deepEqual(actual, modelRows(model).map(rowDigest), label);
}

function insertRows(db, rows, batch = 100) {
  for (let i = 0; i < rows.length; i += batch) {
    const part = rows.slice(i, i + batch);
    db.exec(`INSERT INTO kv (k, val, tag, body) VALUES ${part.map(() => '(?, ?, ?, ?)').join(', ')}`, part.flat());
  }
}

function randomRow(prng) {
  const body = prng.chance(0.2) ? bigText(prng) : prng.chance(0.1) ? null : smallText(prng);
  return { val: prng.chance(0.1) ? null : prng.int(-50, 500), tag: prng.chance(0.2) ? null : prng.pick(TAGS), body };
}

function writeStep(db, model, prng, k) {
  const roll = prng.next();
  if (roll < 0.35) {
    const row = randomRow(prng);
    const run = () => db.exec('INSERT INTO kv (k, val, tag, body) VALUES (?, ?, ?, ?)', [k, row.val, row.tag, row.body]);
    if (model.has(k)) return assert.throws(run, violation);
    run();
    return model.set(k, row);
  }
  if (roll < 0.65) {
    const row = randomRow(prng);
    const sql = 'UPDATE kv SET val = ?, tag = ?, body = ? WHERE k = ?';
    assert.equal(db.exec(sql, [row.val, row.tag, row.body, k]).changes, model.has(k) ? 1 : 0);
    if (model.has(k)) model.set(k, row);
    return undefined;
  }
  if (roll < 0.9) {
    assert.equal(db.exec('DELETE FROM kv WHERE k = ?', [k]).changes, model.has(k) ? 1 : 0);
    return model.delete(k);
  }
  const hi = k + prng.int(0, 6);
  const doomed = [...model.keys()].filter(key => key >= k && key <= hi);
  assert.equal(db.exec('DELETE FROM kv WHERE k BETWEEN ? AND ?', [k, hi]).changes, doomed.length);
  return doomed.forEach(key => model.delete(key));
}

function readStep(db, model, prng, k) {
  const roll = prng.next();
  if (roll < 0.4) {
    const row = model.get(k);
    const expected = row ? [[k, row.val, row.tag, row.body]] : [];
    const actual = db.exec('SELECT k, val, tag, body FROM kv WHERE k = ?', [k]).rows;
    return assert.deepEqual(actual.map(rowDigest), expected.map(rowDigest));
  }
  if (roll < 0.7) {
    const hi = k + prng.int(0, 40);
    const expected = modelRows(model).filter(([key]) => key >= k && key <= hi).map(([key, val]) => [key, val]);
    return assert.deepEqual(db.exec('SELECT k, val FROM kv WHERE k BETWEEN ? AND ? ORDER BY k', [k, hi]).rows, expected);
  }
  if (roll < 0.9) {
    const lo = prng.int(-50, 500);
    const hi = lo + prng.int(0, 15);
    const expected = modelRows(model).filter(([, val]) => val !== null && val >= lo && val <= hi).map(([key, val]) => [key, val]);
    const sql = 'SELECT k, val FROM kv WHERE val BETWEEN ? AND ? ORDER BY val, k';
    return assert.deepEqual(db.exec(sql, [lo, hi]).rows, expected.sort(compareVals));
  }
  const tag = prng.pick(TAGS);
  const expected = modelRows(model).filter(row => row[2] === tag).map(([key]) => [key]);
  return assert.deepEqual(db.exec('SELECT k FROM kv WHERE tag = ? ORDER BY k', [tag]).rows, expected);
}

function maintain(holder, model, step) {
  if (step % 250 === 0) {
    holder.db.checkpoint();
    ok(holder.db);
  }
  if (step % 700 === 0) {
    holder.reopen();
    assertMatches(holder.db, model, `after reopen at step ${step}`);
  }
  if (step % 1100 === 0) {
    holder.db.vacuum();
    ok(holder.db);
  }
}

test('3,000 seeded random steps match a Map across checkpoint, reopen and vacuum', () => withHolder(holder => {
  const prng = createPrng(15_07_01);
  const model = new Map();
  KV_SCHEMA.forEach(sql => holder.db.exec(sql));
  for (let step = 1; step <= 3000; step += 1) {
    const k = prng.int(0, 400);
    if (prng.chance(0.55)) writeStep(holder.db, model, prng, k);
    else readStep(holder.db, model, prng, k);
    maintain(holder, model, step);
  }
  assertMatches(holder.db, model, 'final state');
  holder.reopen();
  assertMatches(holder.db, model, 'final reopen');
  ok(holder.db);
}));

test('overflow text is rewritten shorter, longer and freed without leaking pages', () => withHolder(holder => {
  const prng = createPrng(15_07_02);
  const model = new Map();
  KV_SCHEMA.forEach(sql => holder.db.exec(sql));
  const rows = Array.from({ length: 40 }, (_, k) => [k, k, 'red', bigText(prng)]);
  insertRows(holder.db, rows, 10);
  rows.forEach(([k, val, tag, body]) => model.set(k, { val: val === 0 ? 0 : val, tag, body }));
  holder.db.checkpoint();
  const peak = holder.vfs.totalBytes();
  for (const [k] of rows) {
    const body = k % 3 === 0 ? smallText(prng) : k % 3 === 1 ? makeText(prng, 12_000) : null;
    holder.db.exec('UPDATE kv SET body = ? WHERE k = ?', [body, k]);
    model.set(k, { ...model.get(k), body });
  }
  assertMatches(holder.db, model, 'after rewrite');
  holder.reopen();
  assertMatches(holder.db, model, 'after reopen');
  holder.db.exec('DELETE FROM kv');
  holder.db.checkpoint();
  holder.db.vacuum();
  ok(holder.db);
  assert.ok(holder.vfs.totalBytes() < peak, `bytes ${holder.vfs.totalBytes()} should fall below ${peak}`);
}));

function bulkCheck(holder, keys) {
  const model = new Map(keys.map(k => [k, { val: k % 97, tag: TAGS[k % TAGS.length], body: `row-${k}` }]));
  KV_SCHEMA.forEach(sql => holder.db.exec(sql));
  insertRows(holder.db, keys.map(k => [k, k % 97, TAGS[k % TAGS.length], `row-${k}`]));
  ok(holder.db);
  holder.db.checkpoint();
  holder.reopen();
  assertMatches(holder.db, model, 'after bulk load');
  const range = holder.db.exec('SELECT k FROM kv WHERE k BETWEEN 1000 AND 1009 ORDER BY k').rows;
  assert.deepEqual(range, Array.from({ length: 10 }, (_, i) => [1000 + i]));
  const byVal = holder.db.exec('SELECT k FROM kv WHERE val = 5 ORDER BY k').rows.map(row => row[0]);
  assert.deepEqual(byVal, keys.filter(k => k % 97 === 5).sort((a, b) => a - b));
  ok(holder.db);
}

test('ascending insertion of 3,000 keys keeps order and integrity', () => withHolder(holder => {
  bulkCheck(holder, Array.from({ length: 3000 }, (_, i) => i));
}));

test('descending insertion of 3,000 keys keeps order and integrity', () => withHolder(holder => {
  bulkCheck(holder, Array.from({ length: 3000 }, (_, i) => 2999 - i));
}));

test('deleting every row and inserting again leaves a sound tree', () => withHolder(holder => {
  const { db } = holder;
  KV_SCHEMA.forEach(sql => db.exec(sql));
  insertRows(db, Array.from({ length: 1500 }, (_, k) => [k, k, 'red', `first-${k}`]));
  assert.equal(db.exec('DELETE FROM kv').changes, 1500);
  assert.deepEqual(db.exec('SELECT COUNT(*) FROM kv').rows, [[0]]);
  assert.deepEqual(db.exec("SELECT k FROM kv WHERE tag = 'red'").rows, []);
  ok(db);
  db.checkpoint();
  const model = new Map();
  const rows = Array.from({ length: 1500 }, (_, i) => [i * 2 + 1, -i, 'blue', `second-${i}`]);
  insertRows(db, rows);
  rows.forEach(([k, val, tag, body]) => model.set(k, { val: val === 0 ? 0 : val, tag, body }));
  holder.reopen();
  assertMatches(holder.db, model, 'after reinsertion');
  assert.deepEqual(holder.db.exec('SELECT k FROM kv WHERE val BETWEEN -2 AND 0 ORDER BY val').rows, [[5], [3], [1]]);
  ok(holder.db);
}));

test('a secondary index full of NULLs answers IS NULL and equality lookups', () => withHolder(holder => {
  const { db } = holder;
  KV_SCHEMA.forEach(sql => db.exec(sql));
  let rows = Array.from({ length: 2000 }, (_, k) => [k, k % 50 === 0 ? k : null, k % 7 === 0 ? 'gold' : null, null]);
  insertRows(db, rows);
  const count = match => [[rows.filter(match).length]];
  assert.deepEqual(db.exec('SELECT COUNT(*) FROM kv WHERE val IS NULL').rows, count(row => row[1] === null));
  assert.deepEqual(db.exec('SELECT COUNT(*) FROM kv WHERE tag IS NULL').rows, count(row => row[2] === null));
  assert.deepEqual(db.exec('SELECT k FROM kv WHERE val >= 1900 ORDER BY val').rows, [[1900], [1950]]);
  db.exec('UPDATE kv SET tag = NULL WHERE k < 700');
  db.exec('DELETE FROM kv WHERE val IS NULL AND k % 2 = 0');
  rows = rows.map(([k, val, tag]) => [k, val, k < 700 ? null : tag, null]).filter(([k, val]) => val !== null || k % 2 !== 0);
  assert.deepEqual(db.exec("SELECT COUNT(*) FROM kv WHERE tag = 'gold'").rows, count(row => row[2] === 'gold'));
  assert.deepEqual(db.exec('SELECT COUNT(*) FROM kv WHERE val IS NULL').rows, count(row => row[1] === null));
  holder.reopen();
  assert.deepEqual(holder.db.exec('SELECT COUNT(*) FROM kv WHERE tag IS NULL').rows, count(row => row[2] === null));
  assert.deepEqual(holder.db.exec("SELECT k FROM kv WHERE tag = 'gold' ORDER BY k").rows, rows.filter(row => row[2] === 'gold').map(row => [row[0]]));
  ok(holder.db);
}));

test('deleting 90% of the rows keeps integrity and vacuum shrinks the files', () => withHolder(holder => {
  const prng = createPrng(15_07_07);
  const { db, vfs } = holder;
  KV_SCHEMA.forEach(sql => db.exec(sql));
  insertRows(db, Array.from({ length: 1000 }, (_, k) => [k, k, 'cyan', makeText(prng, 900)]), 50);
  db.checkpoint();
  const before = vfs.totalBytes();
  assert.equal(db.exec('DELETE FROM kv WHERE k % 10 <> 0').changes, 900);
  ok(db);
  db.checkpoint();
  db.vacuum();
  db.checkpoint();
  ok(db);
  assert.ok(vfs.totalBytes() < before, `bytes ${vfs.totalBytes()} should fall below ${before}`);
  holder.reopen();
  const keys = holder.db.exec('SELECT k FROM kv ORDER BY k').rows.map(row => row[0]);
  assert.deepEqual(keys, Array.from({ length: 100 }, (_, i) => i * 10));
  ok(holder.db);
}));

test('extreme and negative integer keys sort numerically in both indexes', () => withHolder(holder => {
  const { db } = holder;
  KV_SCHEMA.forEach(sql => db.exec(sql));
  const keys = [0, -1, 1, 255, 256, -256, 65535, 2 ** 31, -(2 ** 31), 2 ** 32, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];
  insertRows(db, keys.map(k => [k, 0 - k, null, null]));
  const sorted = [...keys].sort((a, b) => a - b);
  holder.reopen();
  assert.deepEqual(holder.db.exec('SELECT k FROM kv ORDER BY k').rows, sorted.map(k => [k]));
  assert.deepEqual(holder.db.exec('SELECT k FROM kv WHERE val < 0 ORDER BY val').rows, sorted.filter(k => k > 0).reverse().map(k => [k]));
  assert.deepEqual(holder.db.exec('SELECT k FROM kv WHERE k BETWEEN -256 AND 256 ORDER BY k').rows, [[-256], [-1], [0], [1], [255], [256]]);
  ok(holder.db);
}));

function codePointCompare(a, b) {
  const x = Array.from(a, ch => ch.codePointAt(0));
  const y = Array.from(b, ch => ch.codePointAt(0));
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

test('a TEXT index orders keys by code point, not by UTF-16 unit', () => withHolder(holder => {
  const { db } = holder;
  db.exec('CREATE TABLE w (id INTEGER PRIMARY KEY, word TEXT UNIQUE)');
  const words = ['', 'a', 'ab', 'B', 'Z', 'é', 'ÿ', 'Ā', '中', 'Ａ', '😀', '\u{10000}', 'zz'];
  words.forEach((word, id) => db.exec('INSERT INTO w (id, word) VALUES (?, ?)', [id, word]));
  const expected = [...words].sort(codePointCompare);
  holder.reopen();
  assert.deepEqual(holder.db.exec('SELECT word FROM w ORDER BY word').rows.map(row => row[0]), expected);
  const above = holder.db.exec("SELECT word FROM w WHERE word > '＀' ORDER BY word").rows.map(row => row[0]);
  assert.deepEqual(above, ['Ａ', '\u{10000}', '😀']);
  assert.throws(() => holder.db.exec("INSERT INTO w (id, word) VALUES (99, '😀')"), violation);
}));

test('a unique index under seeded churn matches the model and rejects duplicates', () => withHolder(holder => {
  const prng = createPrng(15_07_10);
  const { db } = holder;
  db.exec('CREATE TABLE u (id INTEGER PRIMARY KEY, code TEXT UNIQUE)');
  const model = new Map();
  const taken = code => [...model.values()].includes(code);
  for (let step = 0; step < 1200; step += 1) {
    const id = prng.int(0, 200);
    const code = `c${prng.int(0, 300)}`;
    const op = prng.next();
    if (op < 0.4) {
      const run = () => db.exec('INSERT INTO u (id, code) VALUES (?, ?)', [id, code]);
      if (model.has(id) || taken(code)) {
        assert.throws(run, violation);
      } else {
        run();
        model.set(id, code);
      }
    } else if (op < 0.7 && model.has(id)) {
      const run = () => db.exec('UPDATE u SET code = ? WHERE id = ?', [code, id]);
      if (taken(code) && model.get(id) !== code) {
        assert.throws(run, violation);
      } else {
        run();
        model.set(id, code);
      }
    } else if (op < 0.85) {
      assert.equal(db.exec('DELETE FROM u WHERE id = ?', [id]).changes, model.delete(id) ? 1 : 0);
    } else {
      const owner = [...model].find(([, value]) => value === code);
      assert.deepEqual(db.exec('SELECT id FROM u WHERE code = ?', [code]).rows, owner ? [[owner[0]]] : []);
    }
  }
  const expected = [...model].map(([id, code]) => [code, id]).sort((a, b) => codePointCompare(a[0], b[0]));
  assert.deepEqual(db.exec('SELECT code, id FROM u ORDER BY code').rows, expected);
  ok(db);
}));

test('a two-column index answers equality-plus-range queries after random edits', () => withHolder(holder => {
  const prng = createPrng(15_07_11);
  const { db } = holder;
  db.exec('CREATE TABLE g (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER)');
  db.exec('CREATE INDEX g_ab ON g (a, b)');
  const model = new Map(Array.from({ length: 800 }, (_, id) => [id, { a: prng.int(0, 8), b: prng.int(0, 100) }]));
  const values = [...model].map(([id, row]) => [id, row.a, row.b]);
  for (let i = 0; i < values.length; i += 100) {
    const part = values.slice(i, i + 100);
    db.exec(`INSERT INTO g (id, a, b) VALUES ${part.map(() => '(?, ?, ?)').join(', ')}`, part.flat());
  }
  for (let step = 0; step < 400; step += 1) {
    const id = prng.int(0, 800);
    if (prng.chance(0.5)) {
      const row = { a: prng.int(0, 8), b: prng.int(0, 100) };
      db.exec('UPDATE g SET a = ?, b = ? WHERE id = ?', [row.a, row.b, id]);
      if (model.has(id)) model.set(id, row);
    } else {
      db.exec('DELETE FROM g WHERE id = ?', [id]);
      model.delete(id);
    }
  }
  holder.reopen();
  for (let a = 0; a < 8; a += 1) {
    const lo = prng.int(0, 60);
    const expected = [...model].filter(([, r]) => r.a === a && r.b >= lo && r.b <= lo + 30)
      .map(([id, r]) => [id, r.b]).sort((x, y) => x[1] - y[1] || x[0] - y[0]);
    const sql = 'SELECT id, b FROM g WHERE a = ? AND b BETWEEN ? AND ? ORDER BY b, id';
    assert.deepEqual(holder.db.exec(sql, [a, lo, lo + 30]).rows, expected);
  }
  ok(holder.db);
}));

test('a second seed with heavy overflow traffic matches the model after a final vacuum', () => withHolder(holder => {
  const prng = createPrng(15_07_12);
  const model = new Map();
  KV_SCHEMA.forEach(sql => holder.db.exec(sql));
  for (let step = 1; step <= 600; step += 1) {
    const k = prng.int(0, 60);
    const row = { val: prng.int(0, 10), tag: prng.pick(TAGS), body: prng.chance(0.7) ? bigText(prng) : smallText(prng) };
    if (model.has(k) && prng.chance(0.3)) {
      holder.db.exec('DELETE FROM kv WHERE k = ?', [k]);
      model.delete(k);
    } else {
      holder.db.exec('DELETE FROM kv WHERE k = ?', [k]);
      holder.db.exec('INSERT INTO kv (k, val, tag, body) VALUES (?, ?, ?, ?)', [k, row.val, row.tag, row.body]);
      model.set(k, row);
    }
    if (step % 150 === 0) holder.db.checkpoint();
  }
  holder.db.vacuum();
  ok(holder.db);
  holder.reopen();
  assertMatches(holder.db, model, 'after vacuum and reopen');
}));
