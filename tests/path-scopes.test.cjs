const { test } = require('node:test');
const assert = require('node:assert/strict');
const { briefFiles } = require('../electron/features/agents/dispatch-memory.cjs');
const { briefPaths, pathOf } = require('../electron/features/memory/path-scopes.cjs');

// The patterns before a match could only start where a word starts.
const oldFiles = text => text.match(/[\p{L}\d_.-]+(?:\/[\p{L}\d_.-]+)+/gu) ?? [];
const oldPaths = text => (text.match(/[\p{L}\d_.-]+(?:[/\\][\p{L}\d_.-]+)+/gu) ?? []).map(pathOf).filter(Boolean);

test('the paths a brief names are those the former patterns found', () => {
  const parts = ['a', 'Z', '7', '_', '.', '-', '..', '/', '/', '\\', '\\', '//', ' ', '\n', ':', '*', '中', 'é', 'e\u0301', '𝒳', '😀', '\ud835', '\udcb3', 'src', 'x.cjs'];
  let seed = 7, found = 0;
  const next = limit => (seed = seed * 48271 % 2147483647) % limit;
  for (let round = 0; round < 5000; round++) {
    const text = Array.from({ length: 1 + next(40) }, () => parts[next(parts.length)]).join('');
    const files = oldFiles(text);
    found += files.length;
    assert.deepEqual(briefFiles(text), files, JSON.stringify(text));
    assert.deepEqual(briefPaths(text), oldPaths(text), JSON.stringify(text));
  }
  assert.ok(found > 1000);
  assert.deepEqual(briefPaths('See src\\a.js, /etc/b.txt and ./src/中/c.ts.'), oldPaths('See src\\a.js, /etc/b.txt and ./src/中/c.ts.'));
});
