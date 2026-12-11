import test from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, createPatch, applyPatch } from '../src/diff.js';

test('diffs lines', () => {
  assert.deepEqual(diffLines('a\nb\nc\n', 'a\nx\nc\n'), [
    { type: 'equal', line: 'a' }, { type: 'delete', line: 'b' }, { type: 'insert', line: 'x' }, { type: 'equal', line: 'c' },
  ]);
});

test('creates a patch with headers and one hunk', () => {
  assert.equal(createPatch('a\nb\nc\n', 'a\nx\nc\n'), '--- a\n+++ b\n@@ -1,3 +1,3 @@\n a\n-b\n+x\n c\n');
});

test('applies a patch to get the new text', () => {
  const patch = createPatch('one\ntwo\nthree\n', 'one\n2\nthree\nfour\n');
  assert.equal(applyPatch('one\ntwo\nthree\n', patch), 'one\n2\nthree\nfour\n');
});
