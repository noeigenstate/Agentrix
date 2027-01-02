// Rules of section 9 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFilter } from '../src/services/filter.js';

const FIELDS = { name: 'text', sev: 'number', open: 'flag', tags: 'list' };
const filter = () => createFilter({ fields: FIELDS });
const written = (text) => filter().check({ text }).text;

test('9.2 9.3 9.11 one form for every way to write it', () => {
  for (const [text, form] of [
    ['a or b c', 'a or b and c'], ['(a or (b or c)) and (d and e)', '(a or b or c) and d and e'], ['not (not a) or (b)', 'not not a or b'],
    ['"and" "x y" Lamp "a\\"b\\\\"', '"and" and "x y" and Lamp and "a\\"b\\\\"'], ['sev IN(007,-0,1.10)open=YES', 'sev in (7, 0, 1.1) and open = yes'],
    ['name = @x tags IS Empty SORT sev DESC , name asc LIMIT 5', 'name = "@x" and tags is empty sort sev desc, name limit 5'], [' \n', ''],
  ]) {
    assert.equal(written(text), form);
    assert.equal(written(form), form);
  }
});

test('9.4 9.5 9.9 the first thing wrong is told with its place', () => {
  for (const [text, code, at] of [
    ['a and ', 'SYNTAX', 6], ['(a', 'SYNTAX', 2], ['a) b', 'SYNTAX', 1], ['size = "x', 'UNKNOWN', 0], ['@no !', 'UNKNOWN', 0], ['a !b', 'SYNTAX', 2],
    ['sev ~ high', 'TYPE', 4], ['sev = "3"', 'TYPE', 6], ['name = or', 'SYNTAX', 7], ['lights in hall', 'UNKNOWN', 0], ['@A', 'SYNTAX', 0], ['"a\\b"', 'SYNTAX', 0],
    ['sort tags', 'TYPE', 5], ['sort sev, sev', 'SYNTAX', 10], ['a limit 05', 'SYNTAX', 8], ['limit 3 sort sev', 'SYNTAX', 8], ['@x = 1', 'UNKNOWN', 0],
  ]) assert.throws(() => filter().check({ text }), (error) => error.code === code && error.at === at, text);
});

test('9.6 9.7 nothing there fits nothing but empty', () => {
  const rows = [{ name: 'Ann' }, { name: '' }, { tags: [] }, { tags: ['ann', 'bob'], sev: 0 }], find = (text) => filter().run({ text, rows }).rows;
  assert.deepEqual([find('name != bob'), find('not name = bob'), find('tags != ann'), find('tags is empty')], [[0], [0, 1, 2, 3], [], [0, 1, 2]]);
  assert.deepEqual([find('ANN'), find('sev < 1'), find('name < b')], [[0, 3], [3], [0]]);
});

test('9.8 what is empty comes last both ways, equals keep their order', () => {
  const rows = [{}, { sev: 1, name: 'b' }, { sev: 2 }, { sev: 1, name: 'A' }, { sev: 1, name: 'B' }], find = (text) => filter().run({ text, rows }).rows;
  assert.deepEqual([find('sort sev'), find('sort sev desc'), find('sort sev, name desc limit 2')], [[1, 3, 4, 2, 0], [2, 1, 3, 4, 0], [1, 4]]);
});

test('9.10 saved filters follow each other and never in a circle', () => {
  const one = filter();
  const refused = (name, text, code, at) => assert.throws(() => one.save({ name, text }), (error) => error.code === code && error.at === at);
  refused('a', 'x or @a', 'LOOP', 5);
  one.save({ name: 'a', text: 'x or y' });
  one.save({ name: 'b', text: 'not @a' });
  refused('a', '@b', 'LOOP', 0);
  refused('a', 'x sort nothing', 'SYNTAX', 2);
  refused('a', '  ', 'SYNTAX', 2);
  one.save({ name: 'a', text: 'z' });
  assert.deepEqual(one.explain({ text: '@b sev = 1', row: { name: 'x' } }), { match: false, terms: [{ term: '@b', match: true }, { term: 'sev = 1', match: false }] });
  assert.throws(() => one.forget({ name: 'a' }), (error) => error.code === 'STATE' && error.users.join() === 'b');
});
