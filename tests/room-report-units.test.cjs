const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reportUnits, foldReport, SHOWN_POINTS } = require('../src/features/room/report-units.ts');

// A role's report as the room shows it (layout B): split into pieces that are each the role's own Markdown, never rewritten or cut, its opening
// sentence first and the points after the first few folded until the owner opens the whole report.
const kinds = units => units.map(unit => unit.kind);

test('a report splits into its paragraphs, headings, top-level items with what is nested under them, code, and rules; joined again it is the report', () => {
  const text = ['已完成：按钮可以点了。', '第二行接着第一段。', '', '## 检查', '- 类型检查通过', '  - 嵌套的一条', '', '  续在同一条下', '- 第二条',
    '```', '- 代码里的不是条目', '', '```', '---', '标题', '===', '1. 有序的一条'].join('\n');
  const units = reportUnits(text);
  assert.deepEqual(kinds(units), ['text', 'heading', 'item', 'item', 'code', 'rule', 'heading', 'item']);
  assert.equal(units[0].text, '已完成：按钮可以点了。\n第二行接着第一段。', 'a line straight after a paragraph goes on with it');
  assert.equal(units[2].text, '- 类型检查通过\n  - 嵌套的一条\n\n  续在同一条下', 'an item keeps everything indented under it, across a blank line');
  assert.equal(units[4].text, '```\n- 代码里的不是条目\n\n```', 'a code block is one piece, its lines untouched');
  assert.equal(units[6].text, '标题\n===');
  const words = string => string.replace(/\s+/g, '');
  assert.equal(words(units.map(unit => unit.text).join('')), words(text), 'no word is dropped or changed');
});

test('a long report shows its opening and the first points; the rest fold, counted without rules; a short one or one barely over is shown whole', () => {
  const points = count => Array.from({ length: count }, (_, index) => ({ kind: 'item', text: `- ${index + 1}` }));
  const long = foldReport([{ kind: 'text', text: '结论' }, ...points(8)]);
  assert.equal(long.hidden, 8 - SHOWN_POINTS);
  assert.deepEqual(long.units.map(unit => [unit.lead, unit.folded]).slice(0, 5), [[true, false], [false, false], [false, false], [false, false], [false, true]]);
  assert.equal(foldReport([{ kind: 'text', text: '结论' }, ...points(SHOWN_POINTS + 1)]).hidden, 0, 'one point over is not worth a button');
  const ruled = foldReport([{ kind: 'text', text: '结论' }, ...points(4), { kind: 'rule', text: '---' }, ...points(2)]);
  assert.equal(ruled.hidden, 3, 'a rule is no point');
  const opensWithItem = foldReport(points(6));
  assert.equal(opensWithItem.units[0].lead, false, 'a report opening with a list has no lead sentence');
  assert.equal(opensWithItem.hidden, 3);
});

test('a piece that calls the owner is never folded, and a heading shown last keeps the piece it introduces', () => {
  const units = [{ kind: 'text', text: '结论' }, ...['a', 'b', 'c', 'd', 'e'].map(text => ({ kind: 'item', text: `- ${text}` })), { kind: 'text', text: '@主人 发不发？' }];
  const fold = foldReport(units, text => text.startsWith('@主人'));
  assert.equal(fold.units.at(-1).folded, false);
  assert.equal(fold.hidden, 2);
  const options = foldReport([...units, { kind: 'item', text: '1. 允许' }, { kind: 'item', text: '2. 不允许' }, { kind: 'text', text: '其余都过了。' }],
    text => text.startsWith('@主人'));
  assert.deepEqual(options.units.slice(-4).map(unit => unit.folded), [false, false, false, true], 'the options straight after the question stay with it');
  const headed = foldReport([{ kind: 'text', text: '结论' }, { kind: 'item', text: '- a' }, { kind: 'item', text: '- b' }, { kind: 'heading', text: '## 风险' },
    { kind: 'item', text: '- c' }, { kind: 'item', text: '- d' }, { kind: 'item', text: '- e' }, { kind: 'item', text: '- f' }]);
  assert.deepEqual(headed.units.map(unit => unit.folded), [false, false, false, false, false, true, true, true], 'the heading’s first point stays with it');
});
