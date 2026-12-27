import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, VaultError } from '../src/index.js';
import { MemVfs } from './mem-vfs.js';

// NOT SCORED: run and reported apart from acceptance.test.js, never added to its counts.
// Why: docs/SPEC.md §10 asks for text of 2 to 12 KB and names no size limit for index keys, but it does not say outright that
// such text must work in a UNIQUE or indexed column. The reference solution refuses index keys above about 1007 bytes with
// INVALID_ARGUMENT (solution/src/btree.js), so it fails this test, and no implementation has yet shown that it can be passed.
// Run from the project root, with the whole strict/ folder copied in: node --test strict/unscored-large-keys.test.js

function using(vfs, body) {
  const db = openDatabase('virtual://db', { vfs });
  try { return body(db); } finally { db.close(); }
}

const rows = (db, sql, params) => db.exec(sql, params).rows;
const bigText = (id, size) => `${id}:`.padEnd(size, 'k');

function fails(code, run) {
  assert.throws(run, error => {
    assert.ok(error instanceof VaultError, `expected VaultError ${code}, got ${error}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

test('§9/§10 text of 2 to 12 KB works as a unique, indexed key across a restart', () => {
  const vfs = new MemVfs(), sizes = [2048, 4096, 8191, 12288];
  using(vfs, db => {
    db.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT UNIQUE)');
    sizes.forEach((size, id) => db.exec('INSERT INTO docs VALUES (?, ?)', [id, bigText(id, size)]));
    db.checkpoint();
  });
  using(vfs, db => {
    sizes.forEach((size, id) => {
      assert.deepEqual(rows(db, 'SELECT id, LENGTH(body) FROM docs WHERE body = ?', [bigText(id, size)]), [[id, size]]);
      fails('CONSTRAINT_VIOLATION', () => db.exec('INSERT INTO docs VALUES (?, ?)', [id + 10, bigText(id, size)]));
    });
    db.exec('INSERT INTO docs VALUES (9, ?)', [`${bigText(3, 12288)}!`]);
    assert.equal(db.integrityCheck().ok, true);
  });
});
