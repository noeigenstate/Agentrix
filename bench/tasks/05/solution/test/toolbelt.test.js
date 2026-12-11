import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVersion, compareVersions, satisfies } from '../src/semver.js';
import { parseDuration, formatDuration } from '../src/duration.js';
import { slugify, uniqueSlug } from '../src/slug.js';
import { parseRanges, formatRanges, subtractRanges } from '../src/ranges.js';
import { render, TemplateError } from '../src/template.js';

test('versions: prerelease order, ranges and bad input', () => {
  assert.deepEqual(parseVersion('v1.0.0-rc.1+b').prerelease, ['rc', 1]);
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0-beta.11', '1.0.0-beta.2'), 1);
  assert.equal(satisfies('0.2.9', '^0.2.3'), true);
  assert.equal(satisfies('2.1.0', '~1.2.0 || >=2.0.0 <3.0.0'), true);
  assert.throws(() => parseVersion('01.0.0'), RangeError);
  assert.throws(() => satisfies('1.0.0', '^1'), RangeError);
});

test('durations: units in order, long form and round trip', () => {
  assert.equal(parseDuration('-1d 2ms'), -86400002);
  assert.throws(() => parseDuration('30m1h'), RangeError);
  assert.equal(formatDuration(3661000, { long: true }), '1 hour, 1 minute, 1 second');
  assert.equal(parseDuration(formatDuration(-90061001)), -90061001);
});

test('slugs: accents, word boundaries and free numbers', () => {
  assert.equal(slugify('Crème & Straße'), 'creme-and-strasse');
  assert.equal(slugify('one two three', { maxLength: 8 }), 'one-two');
  assert.equal(uniqueSlug('one two', ['one-two', 'one-two-2']), 'one-two-3');
  assert.equal(uniqueSlug('', []), 'untitled');
});

test('ranges: parse, format and subtract', () => {
  assert.deepEqual(parseRanges('7-, 2-3, 1', { max: 9 }), [[1, 3], [7, 9]]);
  assert.throws(() => parseRanges('3-1'), RangeError);
  assert.equal(formatRanges([[3, 3], [1, 2]]), '1-3');
  assert.deepEqual(subtractRanges([[1, 9]], [[4, 5]]), [[1, 3], [6, 9]]);
});

test('templates: escaping, raw, filters and errors', () => {
  assert.equal(render('{{ a | default: - | upper }} {{{ b }}} {{ b }}', { b: '<i>' }), '- <i> &lt;i&gt;');
  assert.equal(render('\\{{ x }}', {}), '{{ x }}');
  assert.equal(render('{{ toString }}', {}), '');
  assert.throws(() => render('{{ x | nope }}', {}), TemplateError);
});
