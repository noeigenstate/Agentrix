// Six points: footnotes (chapter 6), where their markers stand, which page takes which line, and where it stands there.
import assert from 'node:assert/strict';
import { docOf, documents, field, para, PLAIN, point, texts } from './kit.js';

const NOTED = { blocks: [1, 5], words: [3, 12], notes: 0.5, noteWords: [1, 10], width: [10, 20], height: [30, 80], ends: 1, noteGap: 0.5 };
const shown = ({ layout }, blocks, page) => texts(layout(docOf(blocks, page)));

point('[4.2, 5.3, 6.4] a page needs one line of its last note, then takes as much of it as there is room for', (api, tools) => {
  const long = [para('p', 'a\nb{x\ny\nz}\nc\nd')], two = [para('p', 'a{x\ny}\nb{z\nw}\nc')];
  assert.deepEqual(shown(api, long, { height: 50 }), ['a / b[1] / c / d / | / [1] x', '| / y / z']);
  assert.deepEqual(shown(api, long, { height: 45 }), ['a / b[1] / c / | / [1] x', 'd / | / y / z']);
  assert.deepEqual(shown(api, long, { height: 54, noteGap: 5 }), ['a / b[1] / c / | / [1] x', 'd / | / y / z']);
  assert.deepEqual(shown(api, two, { height: 50 }), ['a[1] / b[2] / | / [1] x / y / [2] z', 'c / | / w']);
  assert.deepEqual(shown(api, two, { height: 40 }), ['a[1] / | / [1] x / y', 'b[2] / c / | / [2] z / w']);
  documents(api, tools, { ...NOTED, noteIndent: 0.4 });
});

point('[3.3, 6.1, 6.3] notes are numbered through the document and stand in order, those left over first, whatever holds their markers', (api, tools) => {
  const text = [para('p', 'a{p\nq\nr}\nb\nc{s}\nd', { left: 4, right: 8 })];
  assert.deepEqual(shown(api, text, { height: 30 }), ['a[1] / b / | / [1] p', '| / q / r', 'c[2] / d / | / [2] s']);
  assert.deepEqual(shown(api, text, { height: 40 }), ['a[1] / b / | / [1] p / q', 'c[2] / d / | / r / [2] s']);
  const narrow = [para('p', '{aaa bbb ccc}', { left: 15 }), para('q', 'a{b}{c}', { newPage: true })];
  assert.deepEqual(shown(api, narrow, { width: 15 }), ['[1] / | / [1] aaa bbb ccc', 'a[2][3] / | / [2] b / [3] c']);
  const { pages } = api.layout(docOf(narrow));
  assert.deepEqual(pages.map(({ notes }) => notes.map(({ note, line }) => [note, line])), [[[1, 0]], [[2, 0], [3, 0]]]);
  documents(api, tools, { ...NOTED, kinds: ['para', 'para', 'head'], indents: 0.6, notes: 0.8, noteWords: [1, 6], blocks: [3, 7] });
});

point('[2.6, 5.4, 5.8, 6.5] with notes left over and no allowed end that fits, a page holds notes alone and the text waits', (api, tools) => {
  const noted = (note, text, more = { keep: true }) => [para('p', `a{${note}}`), para('q', text, more)];
  assert.deepEqual(shown(api, noted('x\ny\nz\nw', 'b\nc\nd'), { height: 30 }), ['a[1] / | / [1] x / y', '| / z / w', 'b / c / d']);
  assert.deepEqual(shown(api, noted('x\ny\nz\nw', 'b\nc\nd\ne'), { height: 30 }), ['a[1] / | / [1] x / y', '| / z / w', 'b / c / d', 'e']);
  assert.deepEqual(shown(api, noted('x\ny\nz\nw', 'b\nc', { orphans: 2 }), { height: 20 }), ['a[1] / | / [1] x', '| / y / z', '| / w', 'b / c']);
  assert.deepEqual(shown(api, noted('x\ny\nz', 'b\nc\nd', { orphans: 2 }), { height: 30 }), ['a[1] / | / [1] x / y', 'b / c / | / z', 'd']);
  documents(api, tools, { ...NOTED, height: [20, 50], keeps: 0.4, ends: 0.3, noteWords: [6, 20], newPage: 0.1, gaps: 0.2 });
});

point('[5.7, 6.6, 6.7] under a line that does not fit with its notes, they go on line by line while there is room', (api, tools) => {
  const many = [para('p', 'a{p}{q\nr}{s}'), para('z', 'z')], tall = { tall: { ...PLAIN, lead: 30 } };
  assert.deepEqual(shown(api, many, { height: 30 }), ['a[1][2][3] / | / [1] p / [2] q', 'z / | / r / [3] s']);
  const gap = api.layout(docOf(many, { height: 30, noteGap: 5 }));
  assert.deepEqual(texts(gap), ['a[1][2][3] / | / [1] p', '| / [2] q / r', 'z / | / [3] s']);
  assert.deepEqual(field(gap, 'y', 'notes'), [[20], [10, 20], [20]]);
  const alone = api.layout(docOf([para('p', 'a{p}{q}', { font: 'tall' }), para('z', 'z')], { height: 30 }, tall));
  assert.deepEqual(alone.pages.map(({ body, notes }) => [body.length, notes.length]), [[1, 0], [1, 2]]);
  documents(api, tools, { ...NOTED, height: [14, 40], notes: 0.9, noteWords: [1, 5], fonts: 0.3, breaks: 0.1 });
});

point('[2.2, 3.5, 4.10, 6.5, 6.7] notes have the font, indent, place and space above that the page gives them, at its foot', ({ layout }, tools) => {
  const fonts = { small: { ...PLAIN, lead: 8 } }, page = { width: 10, font: 'body', noteFont: 'small', noteIndent: 3 };
  const notes = (blocks, more) => layout(docOf(blocks, { ...page, ...more }, fonts)).pages.map((one) => one.notes.map(({ text, x, y, height }) => [text, x, y, height]));
  assert.deepEqual(notes([para('p', 'a{aa bb cc}')], { noteAlign: 'right' }), [[['[1] aa bb', 1, 84, 8], ['cc', 8, 92, 8]]]);
  assert.deepEqual(notes([para('p', 'a{aa bb cc}')], { noteAlign: 'center' }), [[['[1] aa bb', 0, 84, 8], ['cc', 5, 92, 8]]]);
  assert.deepEqual(notes([para('p', 'a{b\nc}')], { height: 30, noteGap: 25 }), [[], [['[1] b', 0, 25, 8]], [['c', 3, 25, 8]]]);
  assert.deepEqual(notes([para('p', [{ note: [{ text: 'x ' }, { text: 'y', font: 'body' }], font: 'body' }], { font: 'body' })], {}), [[['[1] x y', 0, 90, 10]]]);
  documents({ layout }, tools, { ...NOTED, noteFont: 0.7, noteIndent: 0.8, shrink: 0.5, fonts: 0.3, soft: 0.15, noteGap: 0.8, height: [24, 70] });
});

point('[3.3, 3.7, 4.1, 4.11] a marker is part of the text: it widens with its number and takes no break or hyphen before it', (api, tools) => {
  const body = (text, width) => field(api.layout(docOf([para('p', text)], { width, height: 1000 })), 'text')[0].join(' / ');
  assert.equal(body('abcd\u00ad{x}', 5), 'abcd[1]');
  assert.equal(body('ab-{x}', 3), 'ab-[1]');
  assert.equal(body('ab {x}', 4), 'ab / [1]');
  assert.equal(body('{x}\u00adab', 4), '[1]- / ab');
  assert.equal(body('{x}-ab', 4), '[1]- / ab');
  assert.equal(body('ab-[1]', 3), 'ab- / [1]');
  assert.equal(body(`${'a{x}\n'.repeat(8)}bb c{x} d\nbb c{x} d`, 9).split(' / ').slice(8).join(' / '), 'bb c[9] d / bb c[10] / d');
  const tall = { tall: { ...PLAIN, lead: 15 } };
  const [{ body: lines, notes }] = api.layout(docOf([para('p', [{ text: 'a' }, { note: [{ text: 'b' }], font: 'tall' }])], {}, tall)).pages;
  assert.deepEqual([...lines, ...notes].map(({ height }) => height), [15, 10]);
  documents(api, tools, { ...NOTED, height: [400, 400], notes: 0.9, blocks: [4, 8], words: [3, 8], noteWords: [1, 2], soft: 0.15, dash: 0.1, odd: 0.25, fonts: 0.25, width: [6, 14] });
});
