// Six points: what stands on which page (chapter 5), together with the blocks, their lines and the numbers of headings.
import assert from 'node:assert/strict';
import { docOf, documents, field, head, para, PLAIN, point, texts } from './kit.js';

const BLOCKS = { blocks: [3, 8], words: [2, 10], width: [10, 24], height: [20, 70] };

point('[2.5, 5.2, 5.5] the larger of two spaces counts only inside a page, and a block that wants a new page gets no empty one', ({ layout }, tools) => {
  const at = (blocks, height) => field(layout(docOf(blocks, { height })), 'y');
  const two = [para('p', 'a\nb', { before: 9, after: 5 }), para('q', 'c', { before: 7, after: 30 })];
  assert.deepEqual(at(two, 37), [[0, 10, 27]]);
  assert.deepEqual(at(two, 36), [[0, 10], [0]]);
  assert.deepEqual(at([...two, para('r', 'd', { before: 20 })], 77), [[0, 10, 27, 67]]);
  assert.deepEqual(at([para('p', 'a', { newPage: true }), para('q', 'b\nc', { newPage: true }), para('r', 'd', { newPage: true, before: 4 })], 20), [[0], [0, 10], [0]]);
  documents({ layout }, tools, { ...BLOCKS, gaps: 0.7, newPage: 0.2, ends: 1 });
});

point('[2.6, 4.1, 5.4] a paragraph is parted only with enough lines on both sides and never after a soft hyphen', ({ layout }, tools) => {
  const parted = (text, more, page) => texts(layout(docOf([para('p', text, more)], page)));
  const six = 'a\nb\nc\nd\ne\nf', two = 'abcd\u00adefgh';
  assert.deepEqual(parted(six, { orphans: undefined, widows: undefined }, { height: 50 }), ['a / b / c / d', 'e / f']);
  assert.deepEqual(parted(six, { widows: 4 }, { height: 50 }), ['a / b', 'c / d / e / f']);
  assert.deepEqual(parted(six, { orphans: 5 }, { height: 30 }), ['a / b / c', 'd / e / f']);
  assert.deepEqual(parted(six, { orphans: 3, widows: 3 }, { height: 20 }), ['a / b', 'c', 'd / e', 'f']);
  assert.deepEqual(parted(`x\n${two}\ny`, {}, { width: 5, height: 20 }), ['x', 'abcd- / efgh', 'y']);
  assert.deepEqual(parted(`x\n${two}-ijkl`, {}, { width: 5, height: 30 }), ['x / abcd- / efgh-', 'ijkl']);
  documents({ layout }, tools, { ...BLOCKS, blocks: [1, 4], words: [6, 20], soft: 0.4, breaks: 0.15, width: [6, 14] });
});

point('[2.7, 5.4, 5.6, 5.8] a chain that must stay together moves on as a whole, or is parted on one page only', ({ layout }, tools) => {
  const shown = (blocks, height) => texts(layout(docOf(blocks, { height })));
  const title = head('h', 1, 'T\nU', { numbered: false }), held = para('q', 'c\nd', { keep: true, keepNext: true });
  const all = [para('p', 'a\nb'), title, held, para('r', 'e\nf')];
  assert.deepEqual(shown(all, 50), ['a / b', 'T / U / c / d / e', 'f']);
  assert.deepEqual(shown(all, 40), ['a / b', 'T / U / c / d', 'e / f']);
  assert.deepEqual(shown(all, 30), ['a / b', 'T / U / c', 'd / e / f']);
  assert.deepEqual(shown([para('p', 'a'), title], 20), ['a', 'T / U']);
  assert.deepEqual(shown([para('p', 'a', { keepNext: true }), para('q', 'b', { newPage: true })], 30), ['a', 'b']);
  assert.deepEqual(shown([para('p', 'a', { keep: true }), para('q', 'b\nc\nd\ne\nf', { keep: true })], 20), ['a', 'b / c', 'd / e', 'f']);
  documents({ layout }, tools, { ...BLOCKS, kinds: ['para', 'para', 'head'], plainHeads: 1, keeps: 0.4, gaps: 0.3, breaks: 0.2, headWords: [1, 6], newPage: 0.05 });
});

point('[4.11, 5.3, 5.7] a line higher than the page stands alone on it from the top, and the next page starts afresh', ({ layout }, tools) => {
  const fonts = { tall: { ...PLAIN, lead: 40 }, half: { ...PLAIN, lead: 15 } };
  const pages = (runs, more, height = 30) => {
    const result = layout(docOf([para('p', runs, more), para('q', 'z')], { height }, fonts));
    return texts(result).map((text, index) => [text, field(result, 'y')[index].join()]);
  };
  assert.deepEqual(pages([{ text: 'a\n' }, { text: 'b', font: 'tall' }, { text: '\nc\nd' }]), [['a', '0'], ['b', '0'], ['c / d / z', '0,10,20']]);
  assert.deepEqual(pages([{ text: 'a', font: 'half' }, { text: '\n' }, { text: 'b', font: 'half' }, { text: '\nc' }]), [['a / b', '0,15'], ['c / z', '0,10']]);
  assert.deepEqual(pages([{ text: 'a\n' }, { text: 'b', font: 'tall' }, { text: '\nc' }], { keep: true, keepNext: true }), [['a', '0'], ['b', '0'], ['c / z', '0,10']]);
  assert.deepEqual(pages([], { font: 'tall' }), [['', '0'], ['z', '0']]);
  documents({ layout }, tools, { ...BLOCKS, height: [10, 26], lead: [5, 14], fonts: 0.5, breaks: 0.2, gaps: 0.3, keeps: 0.1 });
});

point('[3.4, 3.5, 3.6, 5.4] numbers of headings, before or after the place that names them, are text that breaks lines and pages', ({ layout }, tools) => {
  const shown = (blocks, page) => texts(layout(docOf(blocks, page)));
  const heads = [head('a', 3, ' A'), head('b', 1, '<c>'), head('n', 1, 'N', { numbered: false }), head('c', 2, 'C'), head('d', 4, ''), head('e', 2, '\nE')];
  assert.deepEqual(shown([para('p', 'see <d>-<a> or <b>'), ...heads]), ['see 1.1.0.1-0.0.1 or / 1 / 0.0.1 A / 1 1.1 / N / 1.1 C / 1.1.0.1 / 1.2 / E']);
  assert.deepEqual(shown([para('p', 'ab <d>'), ...heads.slice(1, 5)], { width: 9, height: 30 }), ['ab / 1.1.0.1', '1 1.1 / N / 1.1 C', '1.1.0.1']);
  assert.deepEqual(shown([para('p', 'x\ny'), head('constructor', 1, 'aaa <constructor>'), para('q', 'z')], { width: 5, height: 30 }), ['x / y', '1 aaa / 1 / z']);
  documents({ layout }, tools, { ...BLOCKS, kinds: ['para', 'head'], blocks: [4, 10], refs: 0.6, plainHeads: 0.25, headWords: [0, 4], words: [1, 6], breaks: 0.05, fonts: 0.3, ends: 1 });
});

point('[2.5, 2.6, 4.2, 5.5, 5.6, 8.2] whole documents of paragraphs and headings come out line for line', ({ layout }, tools) => {
  const doc = docOf([
    head('h', 1, 'One two', { align: 'center', before: 5, after: 3 }),
    para('p', 'aaaa bbb ccc dd', { left: 2, first: -2, before: 6, widows: 2, align: 'right' }),
    para('q', 'e\nf', { newPage: false, keepNext: true }),
  ], { width: 10, height: 36 });
  const result = layout(doc);
  assert.deepEqual([texts(result), field(result, 'x'), field(result, 'y')], [['1 One two / aaaa bbb / ccc dd', 'e / f'], [[0, 2, 4], [0, 0]], [[0, 16, 26], [0, 10]]]);
  documents({ layout }, tools, { ...BLOCKS, kinds: ['para', 'para', 'head'], gaps: 0.4, newPage: 0.08, keeps: 0.15,
    indents: 0.5, aligns: 0.6, soft: 0.2, dash: 0.1, breaks: 0.08, shrink: 0.5, fonts: 0.2, refs: 0.1 });
});
