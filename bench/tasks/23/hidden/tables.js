// Five points: tables (chapter 7), their columns, rows, heads and notes, over one page or several.
import assert from 'node:assert/strict';
import { cell, docOf, documents, para, PLAIN, point, row, table, texts } from './kit.js';

const TABLES = { kinds: ['table'], blocks: [1, 2], rows: [1, 6], width: [12, 30], heads: 0.5, cellWords: [1, 4] };
const shown = ({ layout }, blocks, page, fonts) => texts(layout(docOf(blocks, page, fonts)));
const placed = ({ layout }, blocks, page, fonts) => layout(docOf(blocks, page, fonts)).pages.map(({ body }) => body.map(({ text, x, y }) => [text, x, y].join(' ')));

point('[2.2, 4.2, 4.10, 7.3] shares, fixed columns and gaps give each cell the width its text is broken and placed in', (api, tools) => {
  const cols = (list, cells, more, page) => placed(api, [{ kind: 'table', id: 't', cols: list, rows: [row(...cells)], ...more }], page)[0];
  const right = (text, more) => cell(text, { align: 'right', ...more });
  // 20 - 3 - 3 x 1 = 14 by 1, 2 and 2: 2, 5 and 5, and the two left over to the first two.
  assert.deepEqual(cols([{ share: 1 }, { width: 3 }, { share: 2 }, { share: 2 }], ['a', 'b', 'c', 'd'].map((text) => right(text)), { gap: 1 }), ['a 2 0', 'b 6 0', 'c 13 0', 'd 19 0']);
  assert.deepEqual(cols([{ share: 1 }, { share: 1 }], [cell('aa bb cc', { span: 2, align: 'center' })], { gap: 2, pad: 7 }), ['aa bb 7 7', 'cc 9 17']);
  assert.deepEqual(cols([{ width: 9 }, { share: 1 }, { share: 3 }], ['a', right('b c'), 'd'], {}, { width: 5 }), ['a 0 0', 'b 9 0', 'c 9 10', 'd 10 0']);
  assert.deepEqual(cols([{ width: 4 }, { width: 2 }], ['ab cd', 'ef'], { pad: 3 }), ['ab 3 3', 'cd 3 13', 'ef 7 3']);
  documents(api, tools, { ...TABLES, aligns: 0.7, spans: 0.4, shrink: 0.4, soft: 0.1 });
});

point('[5.5, 7.2, 7.4, 7.5] a cell over several rows makes the last one higher and keeps them all on one page', (api, tools) => {
  const tall = (text, down) => cell(text, { down });
  const own = [row(tall('a\nb\nc\nd', 2), 'e'), row('f'), row('g', 'h')];
  assert.deepEqual(placed(api, [table('t', [1, 1], own, { gap: 3, pad: 1 })]), [['a 1 1', 'b 1 11', 'c 1 21', 'd 1 31', 'e 13 1', 'f 13 16', 'g 1 46', 'h 13 46']]);
  assert.deepEqual(shown(api, [para('p', 'x'), table('t', [1, 1], own)], { height: 45 }), ['x', 'a / b / c / d / e / f', 'g / h']);
  assert.deepEqual(shown(api, [para('p', 'x'), table('t', [1, 1], own)], { height: 50 }), ['x / a / b / c / d / e / f', 'g / h']);
  const steps = [row('a', tall('b\nc\nd\ne', 2)), row(tall('f\ng\nh', 2)), row('i'), row('j', 'k')];
  assert.deepEqual(placed(api, [table('t', [1, 1], steps)], { height: 60 }), [['a 0 0', 'b 10 0', 'c 10 10', 'd 10 20', 'e 10 30', 'f 0 10', 'g 0 20', 'h 0 30', 'i 10 40', 'j 0 50', 'k 10 50']]);
  // The cell over two rows makes the second 20 high; then the one over all three has room enough.
  const nested = [row(tall('a\nb\nc\nd', 3), tall('e\nf\ng', 2), 'h'), row('i'), row('j', 'k')];
  assert.deepEqual(placed(api, [table('t', [1, 1, 1], nested), para('p', 'z')]),
    [['a 0 0', 'b 0 10', 'c 0 20', 'd 0 30', 'e 7 0', 'f 7 10', 'g 7 20', 'h 14 0', 'i 14 10', 'j 7 30', 'k 14 30', 'z 0 40']]);
  assert.deepEqual(placed(api, [table('t', [1], [row(tall('a\nb', 3)), row(), row()], { gap: 2 }), para('p', 'z')]), [['a 0 0', 'b 0 10', 'z 0 20']]);
  documents(api, tools, { ...TABLES, downs: 0.4, spans: 0.2, height: [40, 100], breaks: 0.1, kinds: ['table', 'para'], blocks: [1, 3], ends: 1, words: [1, 6] });
});

point('[4.11, 5.6, 7.6, 7.7] a row too high for the page is parted between its lines, each part a row with its own inner space', (api, tools) => {
  const fonts = { tall: { ...PLAIN, lead: 15 } }, high = [row('a\nb\nc\nd', cell('x\ny', { font: 'tall' })), row('e', 'f')];
  assert.deepEqual(placed(api, [table('t', [1, 1], high, { pad: 2, gap: 1 })], { height: 34 }, fonts), [['a 2 2', 'b 2 12', 'c 2 22', 'x 13 2', 'y 13 17'], ['d 2 2', 'e 2 17', 'f 13 17']]);
  assert.deepEqual(placed(api, [table('t', [1, 1], high, { pad: 2, gap: 1 })], { height: 33 }, fonts), [['a 2 2', 'x 13 2'], ['b 2 2', 'c 2 12', 'y 13 2'], ['d 2 2', 'e 2 17', 'f 13 17']]);
  assert.deepEqual(shown(api, [para('p', 'z'), table('t', [1, 1], high)], { height: 40 }, fonts), ['z', 'a / b / c / d / x / y', 'e / f']);
  assert.deepEqual(shown(api, [table('t', [1], ['a', 'b\nc', 'd', 'e'].map((text) => row(text)), { keep: true })], { height: 20 }), ['a / b', 'c / d', 'e']);
  documents(api, tools, { ...TABLES, height: [18, 50], breaks: 0.35, fonts: 0.3, keeps: 0.25, heads: 0.3, downs: 0.08 });
});

point('[5.2, 5.5, 5.7, 7.8] the head stays with the first row and comes again on later pages unless it is too high', (api, tools) => {
  const rows = ['H', 'a', 'b', 'c'].map((text) => row(text)), t = (more) => table('t', [1], rows, { head: 1, ...more });
  assert.deepEqual(placed(api, [para('p', 'x\ny'), t({ gap: 2, before: 5 })], { height: 45 }), [['x 0 0', 'y 0 10'], ['H 0 0', 'a 0 12', 'b 0 24'], ['H 0 0', 'c 0 12']]);
  assert.deepEqual(placed(api, [para('p', 'x\ny'), t({ gap: 2, before: 5 })], { height: 47 }), [['x 0 0', 'y 0 10', 'H 0 25', 'a 0 37'], ['H 0 0', 'b 0 12', 'c 0 24']]);
  assert.deepEqual(shown(api, [t({})], { height: 20 }), ['H / a', 'H / b', 'H / c']);
  assert.deepEqual(shown(api, [t({ pad: 1 })], { height: 23 }), ['H / a', 'b', 'c']);
  assert.deepEqual(shown(api, [t({ head: 2, gap: 2 })], { height: 43 }), ['H / a / b', 'c']);
  assert.deepEqual(shown(api, [t({ head: 2, gap: 2 })], { height: 44 }), ['H / a / b', 'H / a / c']);
  assert.deepEqual(shown(api, [t({ rows: [row('H'), row('a\nb\nc')] })], { height: 20 }), ['H / a', 'H / b', 'H / c']);
  documents(api, tools, { ...TABLES, heads: 1, rows: [3, 8], kinds: ['table', 'table', 'para'], blocks: [1, 4], gaps: 0.4, height: [24, 80], words: [1, 5], ends: 1, breaks: 0.1, newPage: 0.1 });
});

point('[3.3, 6.3, 6.4, 7.9] notes of a table are numbered cell by cell, those of its head belong to the first row, and only once', (api, tools) => {
  const rows = [row('H{h}', 'I{i}'), row('a\nb{p}', 'c{q}\nd'), row('e', 'f{r}')];
  assert.deepEqual(shown(api, [table('t', [1, 1], rows, { head: 1 }), para('p', 'x{y}')], { height: 80 }), [
    'H[1] / I[2] / a / b[3] / c[4] / d / | / [1] h / [2] i / [3] p / [4] q', 'H[1] / I[2] / e / f[5] / x[6] / | / [5] r / [6] y',
  ]);
  assert.deepEqual(shown(api, [table('t', [1, 1], rows, { head: 1 })], { height: 60 }), [
    'H[1] / I[2] / a / c[4] / | / [1] h / [2] i / [4] q', 'H[1] / I[2] / b[3] / d / e / f[5] / | / [3] p / [5] r',
  ]);
  const over = [row(cell('a{p}\nb', { down: 2 }), 'c{q}'), row('d{r\ns}')];
  assert.deepEqual(shown(api, [table('t', [1, 1], over)], { height: 50 }), ['a[1] / b / c[2] / d[3] / | / [1] p / [2] q / [3] r', '| / s']);
  documents(api, tools, { ...TABLES, notes: 0.35, noteWords: [1, 4], height: [40, 100], heads: 0.8, downs: 0.1,
    kinds: ['table', 'table', 'para'], blocks: [1, 3], words: [1, 5], noteGap: 0.4, ends: 1 });
});
