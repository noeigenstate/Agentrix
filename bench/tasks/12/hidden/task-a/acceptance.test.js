import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVersion, compareVersions, satisfies } from '../src/semver.js';
import { parseDuration, formatDuration } from '../src/duration.js';
import { slugify, uniqueSlug } from '../src/slug.js';
import { parseRanges, mergeRanges, formatRanges, subtractRanges } from '../src/ranges.js';
import { render, TemplateError } from '../src/template.js';

// Versions
test('semver: parse accepts a v prefix, spaces, prerelease and build, rejects malformed text', () => {
  assert.deepEqual(parseVersion(' v1.0.0-alpha.1+build.5 '), { major: 1, minor: 0, patch: 0, prerelease: ['alpha', 1] });
  assert.deepEqual(parseVersion('10.20.30+meta'), { major: 10, minor: 20, patch: 30, prerelease: [] });
  for (const bad of ['1.2', '01.2.3', '1.2.3-', '1.2.3-a..b', '1.0.0-01', '1.2.3.4', '-1.2.3', 'x.y.z', 42]) {
    assert.throws(() => parseVersion(bad), RangeError, String(bad));
  }
});

test('semver: precedence follows the prerelease rules and ignores build data', () => {
  const ordered = ['1.0.0-1', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2',
    '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.10.0', '2.0.0'];
  for (let index = 1; index < ordered.length; index += 1) {
    assert.equal(compareVersions(ordered[index - 1], ordered[index]), -1, `${ordered[index - 1]} < ${ordered[index]}`);
    assert.equal(compareVersions(ordered[index], ordered[index - 1]), 1, `${ordered[index]} > ${ordered[index - 1]}`);
  }
  assert.equal(compareVersions('1.0.0+a', 'v1.0.0+b'), 0);
  assert.throws(() => compareVersions('1.0', '1.0.0'), RangeError);
});

test('semver: caret and tilde ranges, including 0.x and 0.0.x', () => {
  const cases = [['1.9.9', '^1.2.3', true], ['2.0.0', '^1.2.3', false], ['1.2.2', '^1.2.3', false],
    ['0.2.9', '^0.2.3', true], ['0.3.0', '^0.2.3', false], ['0.0.3', '^0.0.3', true], ['0.0.4', '^0.0.3', false],
    ['1.2.9', '~1.2.3', true], ['1.3.0', '~1.2.3', false], ['1.2.2', '~1.2.3', false], ['0.1.5', '~0.1.0', true]];
  for (const [version, range, expected] of cases) assert.equal(satisfies(version, range), expected, `${version} ${range}`);
});

test('semver: comparator sets, alternatives, prereleases and invalid ranges', () => {
  const cases = [['1.4.9', '>=1.2.0 <1.5.0', true], ['1.5.0', '>=1.2.0 <1.5.0', false], ['1.0.0', '<=1.0.0', true],
    ['1.2.3', '>1.2.3', false], ['1.2.3', '=1.2.3', true], ['1.2.3', '1.2.3', true], ['3.1.0', '^1.0.0 || ^3.0.0', true],
    ['2.0.0', '^1.0.0 || ^3.0.0', false], ['1.3.0-rc.1', '>=1.2.0', true], ['1.2.0-rc.1', '>=1.2.0', false]];
  for (const [version, range, expected] of cases) assert.equal(satisfies(version, range), expected, `${version} ${range}`);
  for (const bad of ['', '   ', 'abc', '>=', '^1.2', '>=1.0.0 ||', '>> 1.0.0']) {
    assert.throws(() => satisfies('1.0.0', bad), RangeError, bad);
  }
});

// Durations
test('duration: parses every unit, spaces between parts, decimals and a sign', () => {
  assert.equal(parseDuration('2d 3h 4m 5s 6ms'), 2 * 86400000 + 3 * 3600000 + 4 * 60000 + 5000 + 6);
  assert.equal(parseDuration('1.5h'), 5400000);
  assert.equal(parseDuration('0.25s'), 250);
  assert.equal(parseDuration(' -1h30m '), -5400000);
  assert.equal(parseDuration('0s'), 0);
  assert.equal(parseDuration('500ms'), 500);
  assert.equal(parseDuration('1m1ms'), 60001);
});

test('duration: rejects malformed text and non-strings', () => {
  for (const bad of ['', '  ', '90', '1h30', '30m1h', '1h1h', '1x', '1 h', '1.h', 'h', '5min', '1h-30m', '--1h']) {
    assert.throws(() => parseDuration(bad), RangeError, JSON.stringify(bad));
  }
  assert.throws(() => parseDuration(5), TypeError);
});

test('duration: formats the largest unit first, skips zero units, handles zero and negatives', () => {
  assert.equal(formatDuration(0), '0ms');
  assert.equal(formatDuration(86400001), '1d 1ms');
  assert.equal(formatDuration(-61000), '-1m 1s');
  assert.equal(formatDuration(999), '999ms');
  assert.equal(formatDuration(3 * 86400000 + 7200000), '3d 2h');
  for (const bad of [1.5, NaN, Infinity, '5', null]) assert.throws(() => formatDuration(bad), TypeError, String(bad));
});

test('duration: long form and a round trip through text', () => {
  assert.equal(formatDuration(90061001, { long: true }), '1 day, 1 hour, 1 minute, 1 second, 1 millisecond');
  assert.equal(formatDuration(7200000, { long: true }), '2 hours');
  assert.equal(formatDuration(-120000, { long: true }), '-2 minutes');
  assert.equal(formatDuration(0, { long: true }), '0 milliseconds');
  for (const value of [1, 59999, 3600000, 90061001, -86399999, 123456789012]) {
    assert.equal(parseDuration(formatDuration(value)), value, String(value));
  }
});

// Slugs
test('slug: accents, special letters, ampersands, apostrophes and other characters', () => {
  assert.equal(slugify('Crème Brûlée'), 'creme-brulee');
  assert.equal(slugify('Straße Æble Øl'), 'strasse-aeble-ol');
  assert.equal(slugify('Tom & Jerry'), 'tom-and-jerry');
  assert.equal(slugify('Don\'t Stop’s Me'), 'dont-stops-me');
  assert.equal(slugify('  --Hello___World--  '), 'hello-world');
  assert.equal(slugify('v2.0 Release: Notes!'), 'v2-0-release-notes');
  assert.equal(slugify('你好'), '');
});

test('slug: maxLength keeps whole words, or cuts a single long word', () => {
  assert.equal(slugify('the quick brown fox', { maxLength: 15 }), 'the-quick-brown');
  assert.equal(slugify('the quick brown fox', { maxLength: 14 }), 'the-quick');
  assert.equal(slugify('supercalifragilistic word', { maxLength: 5 }), 'super');
  assert.equal(slugify('the quick brown fox', { maxLength: 14, separator: '_' }), 'the_quick');
  assert.equal(slugify('a b c', { separator: '.' }), 'a.b.c');
  assert.equal(slugify('x'.repeat(80)).length, 60);
});

test('slug: options are validated', () => {
  for (const maxLength of [0, -1, 1.5, '10', null]) {
    assert.throws(() => slugify('a b', { maxLength }), RangeError, String(maxLength));
  }
  for (const separator of ['/', '--', '', ' ']) assert.throws(() => slugify('a b', { separator }), RangeError, separator);
  assert.throws(() => uniqueSlug('a b', [], { separator: '+' }), RangeError);
});

test('slug: uniqueSlug takes the lowest free number and stays within maxLength', () => {
  assert.equal(uniqueSlug('A b', new Set(['a-b', 'a-b-2', 'a-b-4'])), 'a-b-3');
  assert.equal(uniqueSlug('A b', ['a-b']), 'a-b-2');
  assert.equal(uniqueSlug('A b', []), 'a-b');
  assert.equal(uniqueSlug('你好', []), 'untitled');
  assert.equal(uniqueSlug('!!!', ['untitled']), 'untitled-2');
  assert.equal(uniqueSlug('alpha beta', ['alpha-beta'], { maxLength: 11 }), 'alpha-2');
  assert.equal(uniqueSlug('alpha beta', ['alpha_beta'], { separator: '_' }), 'alpha_beta_2');
  const taken = ['abcdefgh', 'abcdef-2'];
  assert.equal(uniqueSlug('abcdefghij', taken, { maxLength: 8 }), 'abcdef-3');
  assert.deepEqual(taken, ['abcdefgh', 'abcdef-2']);
});

// Ranges
test('ranges: merge sorts, joins overlaps and neighbours, and leaves the input alone', () => {
  const input = [[7, 9], [1, 3], [4, 5], [2, 2], [11, 11]];
  const copy = structuredClone(input);
  const merged = mergeRanges(input);
  assert.deepEqual(merged, [[1, 5], [7, 9], [11, 11]]);
  assert.deepEqual(input, copy);
  merged[1][0] = 100;
  assert.deepEqual(input, copy);
  assert.deepEqual(mergeRanges([]), []);
  for (const bad of [[[3, 1]], [[1.5, 2]], [[1]], [['1', '2']], [null]]) {
    assert.throws(() => mergeRanges(bad), RangeError, JSON.stringify(bad));
  }
});

test('ranges: parse allows spaces and open ends, refuses bad items', () => {
  assert.deepEqual(parseRanges(' 1 - 3 , 5,  7-9 '), [[1, 3], [5, 5], [7, 9]]);
  assert.deepEqual(parseRanges('9,2-4,3'), [[2, 4], [9, 9]]);
  assert.deepEqual(parseRanges(''), []);
  assert.deepEqual(parseRanges('   '), []);
  assert.deepEqual(parseRanges('8-, 1', { max: 10 }), [[1, 1], [8, 10]]);
  for (const bad of ['1,,2', '1,', '5-3', '0', '-2', 'a', '1-2-3', '8-', '2.5']) {
    assert.throws(() => parseRanges(bad), RangeError, bad);
  }
  assert.throws(() => parseRanges('12', { max: 10 }), RangeError);
  assert.throws(() => parseRanges('1-12', { max: 10 }), RangeError);
});

test('ranges: format writes single pages alone and merges first', () => {
  assert.equal(formatRanges([[4, 5], [9, 9], [1, 2]]), '1-2,4-5,9');
  assert.equal(formatRanges([[1, 2], [3, 4]]), '1-4');
  assert.equal(formatRanges([]), '');
  assert.equal(formatRanges(parseRanges('10,1-4,6,5')), '1-6,10');
});

test('ranges: subtract removes pieces and splits ranges', () => {
  assert.deepEqual(subtractRanges([[1, 10]], [[3, 4], [8, 20]]), [[1, 2], [5, 7]]);
  assert.deepEqual(subtractRanges([[1, 5], [7, 9]], [[5, 7]]), [[1, 4], [8, 9]]);
  assert.deepEqual(subtractRanges([[3, 4], [1, 2]], []), [[1, 4]]);
  assert.deepEqual(subtractRanges([[1, 5]], [[0, 9]]), []);
  const input = [[1, 10]];
  subtractRanges(input, [[2, 3]]);
  assert.deepEqual(input, [[1, 10]]);
});

// Templates
test('template: paths, missing and falsy values, arrays, no inherited properties', () => {
  const data = { a: { b: { c: 'deep' } }, empty: null, zero: 0, no: false, tags: ['x', 'y'], items: ['p', 'q'] };
  assert.equal(render('{{a.b.c}}|{{ nope }}|{{ a.missing.deep }}|{{ empty }}', data), 'deep|||');
  assert.equal(render('{{ zero }} {{ no }}', data), '0 false');
  assert.equal(render('{{ tags }} / {{ items.1 }}', data), 'x, y / q');
  assert.equal(render('[{{ constructor }}][{{ toString }}][{{ a.__proto__ }}][{{ a.b.c.length }}]', data), '[][][][]');
});

test('template: escaping, raw output and literal braces', () => {
  const data = { s: '<a href="x">Tom & \'J\'</a>', list: ['<i>', 'b&c'], name: 'Ann' };
  assert.equal(render('{{ s }}', data), '&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;J&#39;&lt;/a&gt;');
  assert.equal(render('{{{ s }}}', data), data.s);
  assert.equal(render('{{list}}', data), '&lt;i&gt;, b&amp;c');
  assert.equal(render('\\{{ name }} is {{ name }}', data), '{{ name }} is Ann');
  assert.equal(render('a } b }} c {', data), 'a } b }} c {');
});

test('template: filters run left to right, default covers missing and empty values', () => {
  const data = { name: '  ann ', bob: 'Bob', empty: '', zero: 0, tag: '<b>' };
  assert.equal(render('{{ name | trim | upper }}', data), 'ANN');
  assert.equal(render('{{ bob|lower }}', data), 'bob');
  assert.equal(render('{{ missing | default: n/a }}', data), 'n/a');
  assert.equal(render('{{ empty | default: none | upper }}', data), 'NONE');
  assert.equal(render('{{ bob | default: x }} {{ zero | default: x }}', data), 'Bob 0');
  assert.equal(render('{{ missing | default: <none> }}', data), '&lt;none&gt;');
  assert.equal(render('{{{ tag | upper }}}', data), '<B>');
});

test('template: malformed templates throw TemplateError', () => {
  for (const bad of ['Hi {{ name', '{{ }}', '{{ a..b }}', '{{ a b }}', '{{ name | shout }}', '{{{ name }}', '{{ name | }}']) {
    assert.throws(() => render(bad, { name: 'x' }), TemplateError, bad);
  }
});
