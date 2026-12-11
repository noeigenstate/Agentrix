import test from 'node:test';
import assert from 'node:assert/strict';
import { matchGlob, expandBraces, filterPaths } from '../src/glob.js';

test('*, ? and ** match within and across segments', () => {
  assert.equal(matchGlob('src/*.js', 'src/app.js'), true);
  assert.equal(matchGlob('src/*.js', 'src/lib/app.js'), false);
  assert.equal(matchGlob('file?.txt', 'file1.txt'), true);
  assert.equal(matchGlob('src/**/*.js', 'src/a/b/c.js'), true);
});

test('expands comma groups and integer ranges', () => {
  assert.deepEqual(expandBraces('a.{js,ts}'), ['a.js', 'a.ts']);
  assert.deepEqual(expandBraces('v{1..3}'), ['v1', 'v2', 'v3']);
});

test('filterPaths applies include and exclude rules in order', () => {
  const paths = ['src/a.js', 'src/a.test.js', 'README.md'];
  assert.deepEqual(filterPaths(paths, ['src/*.js', '!src/*.test.js']), ['src/a.js']);
});
