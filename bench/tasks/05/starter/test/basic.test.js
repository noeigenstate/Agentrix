import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVersion, compareVersions, satisfies } from '../src/semver.js';
import { parseDuration, formatDuration } from '../src/duration.js';
import { slugify, uniqueSlug } from '../src/slug.js';
import { parseRanges, formatRanges } from '../src/ranges.js';
import { render } from '../src/template.js';

test('parses and compares versions', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: [] });
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
  assert.equal(satisfies('1.4.0', '^1.2.3'), true);
});

test('parses and formats durations', () => {
  assert.equal(parseDuration('1h30m'), 5400000);
  assert.equal(formatDuration(5400000), '1h 30m');
});

test('makes slugs', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(uniqueSlug('Hello World', ['hello-world']), 'hello-world-2');
});

test('parses and formats ranges', () => {
  assert.deepEqual(parseRanges('1-3,5'), [[1, 3], [5, 5]]);
  assert.equal(formatRanges([[5, 5], [1, 3]]), '1-3,5');
});

test('renders a template', () => {
  assert.equal(render('Hi {{ name }}!', { name: 'Ann' }), 'Hi Ann!');
  assert.equal(render('{{ user.name }}', { user: { name: '<b>' } }), '&lt;b&gt;');
});
