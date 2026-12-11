import test from 'node:test';
import assert from 'node:assert/strict';
import { addUtcDays, diffUtcDays, toUtcDate, toUtcIso } from '../src/core/clock.js';
import { ValidationError } from '../src/core/errors.js';
import { byCreatedAtThenId, formatId, parseIdNumber } from '../src/core/id.js';
import { formatCents, normalizeQuery, slugify } from '../src/core/text.js';
import { normalizeTags, optionalString, requireNonEmptyString, requirePositiveInt, requireUtcDate } from '../src/core/validate.js';

test('clock works in UTC days', () => {
  const at = new Date('2026-03-31T23:30:00.000Z');
  assert.equal(toUtcIso(at), '2026-03-31T23:30:00.000Z');
  assert.equal(toUtcDate(at), '2026-03-31');
  assert.equal(addUtcDays('2026-02-27', 3), '2026-03-02');
  assert.equal(addUtcDays('2026-03-02', -3), '2026-02-27');
  assert.equal(diffUtcDays('2026-03-01', '2026-03-15'), 14);
  assert.equal(diffUtcDays('2026-03-15', '2026-03-01'), -14);
  assert.throws(() => addUtcDays('2026-02-30', 1), ValidationError);
  assert.throws(() => toUtcIso(new Date('nope')), ValidationError);
});

test('ids are padded and sort by number', () => {
  assert.equal(formatId('BK', 7), 'BK-0007');
  assert.equal(parseIdNumber('LN-0042'), 42);
  assert.equal(parseIdNumber('nope'), null);
  const records = [{ id: 'NT-0002', createdAt: '2026-01-01T00:00:00.000Z' }, { id: 'NT-0001', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'NT-0003', createdAt: '2025-12-31T00:00:00.000Z' }];
  assert.deepEqual(records.sort(byCreatedAtThenId).map(record => record.id), ['NT-0003', 'NT-0001', 'NT-0002']);
});

test('validators trim, bound and normalize', () => {
  assert.equal(requireNonEmptyString('  Dune ', 'title', { max: 4 }), 'Dune');
  assert.throws(() => requireNonEmptyString('   ', 'title'), ValidationError);
  assert.throws(() => requireNonEmptyString('Dunes', 'title', { max: 4 }), ValidationError);
  assert.equal(optionalString(undefined, 'note'), '');
  assert.throws(() => requirePositiveInt(1.5, 'n'), ValidationError);
  assert.throws(() => requireUtcDate('2026-13-01', 'day'), ValidationError);
  assert.deepEqual(normalizeTags([' SciFi', 'classic', 'scifi ']), ['scifi', 'classic']);
  assert.deepEqual(normalizeTags(undefined), []);
  assert.throws(() => normalizeTags(['']), ValidationError);
  assert.throws(() => normalizeTags('scifi'), ValidationError);
  assert.throws(() => normalizeTags(Array.from({ length: 21 }, (_, index) => `t${index}`)), ValidationError);
});

test('text helpers', () => {
  assert.equal(normalizeQuery('  The   DUNE '), 'the dune');
  assert.equal(slugify('  Sci-Fi & Space!! '), 'sci-fi-space');
  assert.equal(slugify('Café 2026'), 'caf-2026');
  assert.throws(() => slugify('!!!'), ValidationError);
  assert.equal(formatCents(1234), '$12.34');
  assert.equal(formatCents(5), '$0.05');
  assert.equal(formatCents(250000), '$2500.00');
});
