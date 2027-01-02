import test from 'node:test';
import assert from 'node:assert/strict';
import { layout, openGalley } from '../src/engine.js';

// Every letter is 1 wide, every line 10 high, and a space can lose 0 unless a test says otherwise.
const PLAIN = { lead: 10, space: 1, shrink: 0, other: 1 };

const docOf = (blocks, page = {}, font = {}) => ({
  page: { width: 10, height: 100, font: 'body', ...page }, fonts: { body: { ...PLAIN, ...font } }, blocks,
});
const para = (id, text, more = {}) => ({ kind: 'para', id, runs: [{ text }], align: 'left', orphans: 1, widows: 1, ...more });
const textsOf = (lines) => lines.map(({ text }) => text);
const bodyTexts = (doc) => layout(doc).pages.map(({ body }) => textsOf(body));
const refused = (work, code) => assert.throws(work, (error) => error.name === 'GalleyError' && error.code === code);
const rowOf = (...texts) => ({ cells: texts.map((text) => ({ runs: [{ text }] })) });

test('one short paragraph is one line on one page', () => {
  assert.deepEqual(layout(docOf([para('p', 'ab cd')])), {
    pages: [{
      number: 1, notes: [],
      body: [{ block: 'p', row: null, col: null, line: 0, x: 0, y: 0, width: 5, height: 10, text: 'ab cd', gaps: [1] }],
    }],
  });
});

test('no blocks make no pages', () => {
  assert.deepEqual(layout(docOf([])), { pages: [] });
});

test('lines are chosen for the least cost of the whole paragraph', () => {
  assert.deepEqual(bodyTexts(docOf([para('p', 'aaa bb cc ddddd')], { width: 6 })), [['aaa', 'bb cc', 'ddddd']]);
});

test('a soft hyphen shows only where the line breaks', () => {
  assert.deepEqual(bodyTexts(docOf([para('p', 'abcd\u00adefgh i\u00adj')], { width: 6, hyphenCost: 0 })), [['abcd-', 'efgh', 'ij']]);
});

test('a justified line fills its width from the left', () => {
  const [first, last] = layout(docOf([para('p', 'aa bb cc dddddddd', { align: 'justify' })])).pages[0].body;
  assert.deepEqual([first.gaps, first.width], [[2, 2], 10]);
  assert.deepEqual([last.gaps, last.width], [[], 8]);
});

test('right and center move the line', () => {
  const { body } = layout(docOf([para('r', 'abc', { align: 'right' }), para('c', 'abc', { align: 'center' })])).pages[0];
  assert.deepEqual(body.map(({ x }) => x), [7, 3]);
});

test('a line break in the text always breaks', () => {
  assert.deepEqual(bodyTexts(docOf([para('p', 'a\n\nb')])), [['a', '', 'b']]);
});

test('the larger space stands between two blocks', () => {
  const { body } = layout(docOf([para('p', 'a', { before: 7, after: 3 }), para('q', 'b', { before: 5 })])).pages[0];
  assert.deepEqual(body.map(({ y }) => y), [0, 15]);
});

test('widows and orphans keep lines together', () => {
  const five = para('p', 'a\nb\nc\nd\ne', { widows: 2 });
  assert.deepEqual(bodyTexts(docOf([five], { height: 40 })), [['a', 'b', 'c'], ['d', 'e']]);
  const three = para('q', 'a\nb\nc', { orphans: 3 });
  assert.deepEqual(bodyTexts(docOf([para('p', 'x'), three], { height: 30 })), [['x'], ['a', 'b', 'c']]);
});

test('a heading stays with what follows, and carries its number', () => {
  const head = { kind: 'head', id: 'h', level: 1, runs: [{ text: 'Top' }] };
  assert.deepEqual(bodyTexts(docOf([para('p', 'x'), head, para('q', 'y')], { height: 20 })), [['x'], ['1 Top', 'y']]);
});

test('newPage starts a page', () => {
  assert.deepEqual(bodyTexts(docOf([para('p', 'x', { newPage: true }), para('q', 'y', { newPage: true })])), [['x'], ['y']]);
});

test('a reference shows the number of its heading', () => {
  const head = (id, level) => ({ kind: 'head', id, level, runs: [] });
  const see = { ...para('p', ''), runs: [{ text: 'see ' }, { ref: 'b' }] };
  assert.deepEqual(bodyTexts(docOf([see, head('a', 1), head('b', 2)])), [['see 1.1', '1', '1.1']]);
  refused(() => layout(docOf([see])), 'REF');
});

test('a note stands at the foot of the page of its marker', () => {
  const noted = { ...para('p', ''), runs: [{ text: 'ab' }, { note: [{ text: 'why' }] }] };
  const [page] = layout(docOf([noted], { noteGap: 5 })).pages;
  assert.deepEqual(textsOf(page.body), ['ab[1]']);
  assert.deepEqual(page.notes, [{ note: 1, line: 0, x: 0, y: 90, width: 7, height: 10, text: '[1] why', gaps: [1] }]);
});

test('a long last note goes on at the foot of the next page', () => {
  const noted = { ...para('p', ''), runs: [{ note: [{ text: 'a\nb\nc' }] }] };
  const { pages } = layout(docOf([noted], { height: 30 }));
  assert.deepEqual(pages.map(({ notes }) => textsOf(notes)), [['[1] a', 'b'], ['c']]);
});

test('columns share what the fixed ones leave', () => {
  const table = { kind: 'table', id: 't', cols: [{ width: 3 }, { share: 1 }, { share: 1 }], gap: 1, rows: [rowOf('a', 'b', 'c')] };
  const { body } = layout(docOf([table], { width: 12 })).pages[0];
  assert.deepEqual(body.map(({ row, col, x }) => [row, col, x]), [[0, 0, 0], [0, 1, 4], [0, 2, 9]]);
});

test('a table repeats its head on the next page', () => {
  const table = { kind: 'table', id: 't', cols: [{ share: 1 }], head: 1, rows: ['H', 'a', 'b', 'c'].map((text) => rowOf(text)) };
  assert.deepEqual(bodyTexts(docOf([table], { height: 30 })), [['H', 'a', 'b'], ['H', 'c']]);
});

test('an edit gives the new pages and names the changed ones', () => {
  const galley = openGalley(docOf([para('p', 'a\nb'), para('q', 'c'), para('r', 'd')], { height: 20 }));
  assert.deepEqual(galley.edit([{ op: 'splice', id: 'r', run: 0, at: 1, remove: 0, insert: 'e' }]), { pages: 2, changed: [2] });
  assert.deepEqual(textsOf(galley.page(2).body), ['c', 'de']);
  assert.deepEqual(galley.layout(), layout(galley.doc()));
});

test('blocks can be added, moved, replaced and removed', () => {
  const galley = openGalley(docOf([para('p', 'a')]));
  galley.edit([{ op: 'insert', before: null, block: para('q', 'b') }, { op: 'move', id: 'q', before: 'p' }]);
  assert.deepEqual(textsOf(galley.page(1).body), ['b', 'a']);
  galley.edit([{ op: 'remove', id: 'p' }, { op: 'replace', id: 'q', block: para('z', 'c') }]);
  assert.deepEqual(galley.doc().blocks, [para('z', 'c')]);
});

test('a refused edit changes nothing', () => {
  const galley = openGalley(docOf([para('p', 'a')]));
  const before = galley.doc();
  refused(() => galley.edit([{ op: 'remove', id: 'p' }, { op: 'remove', id: 'p' }]), 'NOT_FOUND');
  refused(() => galley.edit([{ op: 'insert', before: null, block: para('p', 'b') }]), 'EXISTS');
  refused(() => galley.edit([]), 'INVALID');
  refused(() => galley.page(2), 'NOT_FOUND');
  assert.deepEqual(galley.doc(), before);
});

test('wrong input is refused', () => {
  refused(() => layout(docOf([para('p', 'a', { colour: 1 })])), 'INVALID');
  refused(() => layout(docOf([para('p', 'a', { font: 'none' })])), 'INVALID');
  refused(() => layout(docOf([para('p', 'a'), para('p', 'b')])), 'EXISTS');
});
