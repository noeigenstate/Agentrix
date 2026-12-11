import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePointer, formatPointer, getPointer, applyJsonPatch } from '../src/jpatch.js';

test('pointer tokens escape ~ and / and read back', () => {
  assert.deepEqual(parsePointer('/a~1b/c~0d'), ['a/b', 'c~d']);
  assert.equal(formatPointer(['a/b', 'c~d']), '/a~1b/c~0d');
});

test('getPointer reads nested values', () => {
  const doc = { users: [{ name: 'Ann' }, { name: 'Bo' }] };
  assert.equal(getPointer(doc, '/users/1/name'), 'Bo');
  assert.deepEqual(getPointer(doc, ''), doc);
});

test('add, remove and replace return a new document', () => {
  const doc = { list: [1, 2], title: 'old' };
  const next = applyJsonPatch(doc, [
    { op: 'add', path: '/list/1', value: 9 },
    { op: 'remove', path: '/list/0' },
    { op: 'replace', path: '/title', value: 'new' },
  ]);
  assert.deepEqual(next, { list: [9, 2], title: 'new' });
  assert.deepEqual(doc, { list: [1, 2], title: 'old' });
});
