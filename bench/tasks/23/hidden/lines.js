// Six points: where the lines of one text end, and what each of them looks like (chapters 2, 3, 4 and 8).
import assert from 'node:assert/strict';
import { docOf, documents, field, para, PLAIN, point, texts } from './kit.js';
import { layoutOf } from './model.js';
import { chance, makeText } from './random.js';

const shown = ({ layout }, text, page, more) => texts(layout(docOf([para('p', text, more)], page)))[0];

point('[3.1, 3.7, 4.1] runs are tidied as one string before the places to break are looked for', (api, tools) => {
  const cases = [
    [5, [{ text: ' ab ' }, { text: '' }, { text: '  cd ' }], 'ab cd'],
    [5, [{ text: 'abcd' }, { text: '\u00ad' }, { text: 'efgh' }], 'abcd- / efgh'],
    [5, 'abcd\u00ad\u00adefgh', 'abcdefgh'],
    [5, [{ text: 'abcd\u00ad' }, { text: '' }, { text: ' efgh' }], 'abcd / efgh'],
    [3, [{ text: 'ab \u00ad' }, { text: ' cd\u00ad\nef' }], 'ab / cd / ef'],
    [4, 'ab--cd', 'ab-- / cd'],
    [1, '-ab-', '-ab-'],
    [4, 'ab-\u00adcd', 'ab-- / cd'],
    [3, [{ text: 'ab-' }, { text: 'cd- ef' }], 'ab- / cd- / ef'],
    [3, 'a\u00a0b c', 'a\u00a0b / c'],
    [9, 'a \n\n b\n', 'a /  / b / '],
  ];
  for (const [width, text, expected] of cases) assert.equal(shown(api, text, { width }), expected, JSON.stringify(text));
  documents(api, tools, { words: [2, 9], soft: 0.2, dash: 0.2, odd: 0.35, breaks: 0.08, empty: 0.05, width: [4, 16] });
});

point('[2.6, 4.2, 4.8, 4.10] the first line has its own width and place, a line after a break in the text does not', (api, tools) => {
  const text = 'aaaa bbb ccc ddd\nee ff', own = (more, page) => {
    const result = api.layout(docOf([para('p', text, { left: 2, right: 1, ...more })], { width: 10, ...page }));
    return [texts(result)[0], field(result, 'x')[0]];
  };
  assert.deepEqual(own({ first: 3 }), ['aaaa / bbb ccc / ddd / ee ff', [5, 2, 2, 2]]);
  assert.deepEqual(own({ first: -2 }), ['aaaa bbb / ccc ddd / ee ff', [0, 2, 2]]);
  assert.deepEqual(own({ first: -2, align: 'right' }), ['aaaa bbb / ccc ddd / ee ff', [1, 2, 4]]);
  assert.deepEqual(own({ first: -2, align: 'center' }), ['aaaa bbb / ccc ddd / ee ff', [0, 2, 3]]);
  assert.deepEqual(own({ left: 20, first: 5, align: 'center' }), ['aaaa / bbb / ccc / ddd / ee / ff', [25, 20, 20, 20, 20, 20]]);
  documents(api, tools, { words: [3, 12], indents: 0.8, aligns: 1, breaks: 0.08, soft: 0.1 });
});

point('[2.2, 4.5, 4.6, 4.7] the page\'s costs of hyphens in a row and of tight beside loose lines decide the breaks', (api, tools) => {
  const two = (hyphenCost) => shown(api, 'aaaa bb\u00adbbbb cc\u00adcc', { width: 8, hyphenCost });
  assert.equal(two(6), 'aaaa bb- / bbbb cc- / cc');
  assert.equal(two(7), 'aaaa / bbbbbb / cccc');
  assert.equal(shown(api, 'aaaa bb\u00adbb', { width: 8, hyphenCost: 16 }), 'aaaa bb- / bb');
  assert.equal(shown(api, 'aaaa bb\u00adbb', { width: 8, hyphenCost: 17 }), 'aaaa / bbbb');
  // 16 and 9 and the clash of loose beside tight, or 16 and 16 without one.
  const fonts = { body: { ...PLAIN, space: 3, shrink: 2 } }, clash = (clashCost, text) => texts(api.layout({
    page: { width: 12, height: 100, font: 'body', hyphenCost: 0, clashCost }, fonts, blocks: [para('p', text, { align: 'justify' })],
  }))[0];
  assert.equal(clash(6, 'a bbbb cccccccc dd e'), 'a bbbb / cccccccc dd / e');
  assert.equal(clash(8, 'a bbbb cccccccc dd e'), 'a bbbb / cccccccc / dd e');
  documents(api, tools, { words: [6, 14], soft: 0.5, shrink: 0.9, align: 'justify', breaks: 0.05, width: [8, 24] });
});

point('[2.3, 4.3, 4.4, 4.9] spaces give way one by one, each as far as its own font allows, and only so a tight line fits', (api, tools) => {
  const fonts = { wide: { ...PLAIN, space: 3, shrink: 1 }, soft: { ...PLAIN, space: 3, shrink: 3 }, hard: { ...PLAIN, space: 3 } };
  const set = (width, runs, align = 'justify') => {
    const [line, ...more] = api.layout(docOf([para('p', runs, { align })], { width }, fonts)).pages[0].body;
    return [line.text, line.gaps, line.width, line.x, more.length];
  };
  const long = 'c'.repeat(17), runs = [{ text: 'aa ', font: 'wide' }, { text: 'bb' }, { text: ' ', font: 'soft' }, { text: long }];
  assert.deepEqual(set(24, runs), [`aa bb ${long}`, [2, 1], 24, 0, 0]);
  assert.deepEqual(set(23, runs), [`aa bb ${long}`, [2, 0], 23, 0, 0]);
  assert.deepEqual(set(22, runs), ['aa bb', [18], 22, 0, 1]);
  assert.deepEqual(set(26, runs, 'left'), ['aa bb', [3], 7, 0, 1]);
  assert.deepEqual(set(40, runs), [`aa bb ${long}`, [3, 3], 27, 0, 0]);
  assert.deepEqual(set(3, 'abcdef gh'), ['abcdef', [], 6, 0, 1]);
  assert.deepEqual(set(13, [{ text: 'aa bb ', font: 'hard' }, { text: 'cc' }, { text: ' dddddddddd' }]), ['aa bb cc', [4, 3], 13, 0, 1]);
  documents(api, tools, { words: [4, 12], shrink: 1, fonts: 0.6, align: 'justify', breaks: 0.06, letters: [1, 8] });
});

point('[2.3, 4.1, 4.11, 8.3] the fonts of what a line shows give its height and width, a space lost at its end does not', (api, tools) => {
  const fonts = { tall: { lead: 17, space: 4, shrink: 0, other: 2, widths: { '-': 5, '😀': 3, i: 0 } } };
  const set = (width, runs, more) => api.layout(docOf([para('p', runs, more)], { width }, fonts)).pages[0].body.map(({ text, width: w, height, gaps }) => [text, w, height, gaps]);
  assert.deepEqual(set(4, [{ text: 'abc' }, { text: ' ', font: 'tall' }, { text: 'def' }]), [['abc', 3, 10, []], ['def', 3, 10, []]]);
  assert.deepEqual(set(10, [{ text: 'abc' }, { text: ' ', font: 'tall' }, { text: 'def' }]), [['abc def', 10, 17, [4]]]);
  assert.deepEqual(set(8, [{ text: 'abc' }, { text: '\u00ad', font: 'tall' }, { text: 'defghi' }]), [['abc-', 8, 17, []], ['defghi', 6, 10, []]]);
  assert.deepEqual(set(9, [{ text: '😀i-', font: 'tall' }, { text: '😀' }]), [['😀i-😀', 9, 17, []]]);
  assert.deepEqual(set(9, [{ text: 'a\n\n', font: 'tall' }]), [['a', 2, 17, []], ['', 0, 10, []], ['', 0, 10, []]]);
  assert.deepEqual(set(9, [], { font: 'tall' }), [['', 0, 17, []]]);
  documents(api, tools, { words: [2, 9], fonts: 0.8, widths: 0.8, soft: 0.25, dash: 0.15, odd: 0.1, breaks: 0.1, empty: 0.05 });
});

point('[3.2, 4.8, 9.10] equal costs are settled by the rules for ties, and a paragraph of 20000 words is exact in 5 seconds', (api, tools) => {
  // 1 + 16 or 16 + 1, both in three lines; then 9 for one line too full by 1, or for a line with 3 left and one more.
  assert.equal(shown(api, 'aaaa bb cccc dddd', { width: 8 }), 'aaaa bb / cccc / dddd');
  const tight = { ...docOf([para('p', 'aaaaaaaaa b', { align: 'justify' })], { width: 12 }), fonts: { body: { ...PLAIN, space: 3, shrink: 1 } } };
  assert.deepEqual(texts(api.layout(tight)), ['aaaaaaaaa b']);
  documents(api, tools, { words: [6, 16], letters: [1, 3], soft: 0.3, shrink: 0.5, aligns: 0.5, breaks: 0.04, width: [5, 12] });
  for (const words of [1000, 5000, 20000]) {
    const random = chance(tools.seed + words),
      doc = docOf([para('p', makeText(random, { soft: 0.1, dash: 0.05, breaks: 0.001 }, words), { align: 'justify' })], { width: 60, hyphenCost: 50, clashCost: 30 }, {
      body: { ...PLAIN, space: 3, shrink: 1 },
    });
    const start = performance.now(), result = api.layout(doc), spent = performance.now() - start;
    assert.ok(spent <= 5000, `${words} words took ${Math.round(spent)} ms`);
    const mine = texts(layoutOf(doc)), wrong = texts(result).findIndex((page, index) => page !== mine[index]);
    assert.deepEqual([result.pages.length, wrong], [mine.length, -1], `the breaks of ${words} words, first wrong page ${wrong + 1}`);
  }
});
