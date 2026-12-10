const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reportUnits, foldReport, leadCut, LEAD_SENTENCES } = require('../src/features/room/report-units.ts');

// A role's report as the room shows it: split into pieces that are each the role's own Markdown, never rewritten, its opening (one or two sentences)
// first and the rest folded under 详细说明 until the owner opens it.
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

// The owner saw a report whose first "paragraph" was its whole answer, one line per point with no blank line between: all of it was drawn large and bold.
test('the opening is the first paragraph’s first one or two sentences; the rest of that paragraph is the first folded piece, its words kept', () => {
  assert.equal(LEAD_SENTENCES, 2);
  const wall = ['完成：指南已改好，测试角色也收窄了。五个测试只剩边界检查没过。原因是另一个角色的改动。', '按风险派检查：单个开发改完直接交付。', '还没对齐：见待决定事项。'].join('\n');
  const fold = foldReport(reportUnits(wall));
  assert.equal(fold.units[0].text, '完成：指南已改好，测试角色也收窄了。五个测试只剩边界检查没过。', 'two sentences lead');
  assert.equal(fold.units[0].lead, true);
  assert.equal(fold.units[1].text, '原因是另一个角色的改动。\n按风险派检查：单个开发改完直接交付。\n还没对齐：见待决定事项。');
  assert.equal(fold.units[1].folded, true);
  assert.equal(fold.hidden, 1);
  const words = string => string.replace(/\s+/g, '');
  assert.equal(words(fold.units.map(unit => unit.text).join('')), words(wall), 'joined again it is the report');
  assert.equal(leadCut('第一句。\n第二行。'), '第一句。'.length, 'a line break ends the opening when it comes first');
  assert.equal(leadCut('“好了。”他说。然后呢？还有。'), '“好了。”他说。'.length, 'closing quotes stay with their sentence');
  assert.equal(leadCut('Fixed it. Tests pass. More here.'), 'Fixed it. Tests pass.'.length);
  assert.equal(leadCut('改了 `a.b. c` 和 **x。y** 两处。完了。再说。'), '改了 `a.b. c` 和 **x。y** 两处。完了。'.length, 'never inside code or bold');
  assert.equal(foldReport(reportUnits('只有一句。')).hidden, 0, 'a short report is its opening alone');
});

test('everything after the opening folds, counted without rules; a report opening with a list has no opening', () => {
  const points = count => Array.from({ length: count }, (_, index) => ({ kind: 'item', text: `- ${index + 1}` }));
  const long = foldReport([{ kind: 'text', text: '结论' }, ...points(8)]);
  assert.equal(long.hidden, 8);
  assert.deepEqual(long.units.map(unit => [unit.lead, unit.folded]).slice(0, 3), [[true, false], [false, true], [false, true]]);
  const ruled = foldReport([{ kind: 'text', text: '结论' }, ...points(4), { kind: 'rule', text: '---' }, ...points(2)]);
  assert.equal(ruled.hidden, 6, 'a rule is no point');
  const opensWithItem = foldReport(points(6));
  assert.equal(opensWithItem.units[0].lead, false, 'a report opening with a list has no lead sentence');
  assert.equal(opensWithItem.hidden, 6);
});

test('a piece that calls the owner is never folded, nor the options straight after it', () => {
  const units = [{ kind: 'text', text: '结论' }, ...['a', 'b', 'c'].map(text => ({ kind: 'item', text: `- ${text}` })), { kind: 'text', text: '@主人 发不发？' }];
  const fold = foldReport(units, text => text.startsWith('@主人'));
  assert.equal(fold.units.at(-1).folded, false);
  assert.equal(fold.hidden, 3);
  const options = foldReport([...units, { kind: 'item', text: '1. 允许' }, { kind: 'item', text: '2. 不允许' }, { kind: 'text', text: '其余都过了。' }],
    text => text.startsWith('@主人'));
  assert.deepEqual(options.units.slice(-4).map(unit => unit.folded), [false, false, false, true], 'the options straight after the question stay with it');
});
