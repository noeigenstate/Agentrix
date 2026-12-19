const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reportUnits, leadReport, leadCut, LEAD_SENTENCES } = require('../src/features/room/report-units.ts');

// A role's report as the room shows it: split into pieces that are each the role's own Markdown, never rewritten, its opening (one or two sentences)
// first and every other piece whole under it: nothing is folded or dropped.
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
test('the opening is the first paragraph’s first one or two sentences; the rest of that paragraph is the next piece, its words kept', () => {
  assert.equal(LEAD_SENTENCES, 2);
  const wall = ['完成：指南已改好，测试角色也收窄了。五个测试只剩边界检查没过。原因是另一个角色的改动。', '按风险派检查：单个开发改完直接交付。', '还没对齐：见待决定事项。'].join('\n');
  const units = leadReport(reportUnits(wall));
  assert.equal(units[0].text, '完成：指南已改好，测试角色也收窄了。五个测试只剩边界检查没过。', 'two sentences lead');
  assert.equal(units[0].lead, true);
  assert.equal(units[1].text, '原因是另一个角色的改动。\n按风险派检查：单个开发改完直接交付。\n还没对齐：见待决定事项。');
  assert.equal(units[1].lead, false);
  const words = string => string.replace(/\s+/g, '');
  assert.equal(words(units.map(unit => unit.text).join('')), words(wall), 'joined again it is the report');
  assert.equal(leadCut('第一句。\n第二行。'), '第一句。'.length, 'a line break ends the opening when it comes first');
  assert.equal(leadCut('“好了。”他说。然后呢？还有。'), '“好了。”他说。'.length, 'closing quotes stay with their sentence');
  assert.equal(leadCut('Fixed it. Tests pass. More here.'), 'Fixed it. Tests pass.'.length);
  assert.equal(leadCut('改了 `a.b. c` 和 **x。y** 两处。完了。再说。'), '改了 `a.b. c` 和 **x。y** 两处。完了。'.length, 'never inside code or bold');
  assert.equal(leadReport(reportUnits('只有一句。')).length, 1, 'a short report is its opening alone');
});

test('an opening callout, quote or table is never cut: a short one leads whole, a longer one is whole in the normal size', () => {
  const shown = text => leadReport(reportUnits(text)).map(unit => [unit.text, unit.lead]);
  const callout = '> [!WARNING]\n> 不要合并 [补丁](docs/a.md)';
  assert.deepEqual(shown(`${callout}\n\n后文。`), [[callout, true], ['后文。', false]]);
  for (const long of ['> [!NOTE]\n> 第一句。第二句。第三句。', '> 第一行\n> 第二行', '| 项 | 结果 |\n| --- | --- |\n| 测试 | 通过 |']) assert.deepEqual(shown(long), [[long, false]]);
});

test('the opening is cut between sentences only, never inside a colour mark, a link, code, a formula or an address', () => {
  for (const [opening, rest] of [['已检查。结果是!!失败!!，请看 `日志`。', '还有。'], ['已检查。??要保留 $x$ 吗??还没定。', '还有。'], ['已检查。++支持 ``C++`` 编译。都过了++。', '还有。'],
    ['已检查。!!构建失败。原因不明!!。', '还有。'], ['!!构建失败。!!已回退。', '还有。'], ['已检查。见 https://example.org/?q=1 的说明。', '还有。'],
    ['已检查。[说明。第一版](a.md)已更新。', '还有。'], ['已检查。$n!$ 是阶乘。', '还有。'], 
    ['已检查。??要 \\?? 吗。真的??。', '还有。'], ['Great!! Works!!', ' 还有。']]) {
    assert.equal((opening + rest).slice(0, leadCut(opening + rest)), opening);
  }
});

test('every piece after the opening is kept in order, tables and rules too; a report opening with a list has no opening', () => {
  const points = count => Array.from({ length: count }, (_, index) => ({ kind: 'item', text: `- ${index + 1}` }));
  const table = { kind: 'text', text: '| 项 | 结果 |\n| --- | --- |\n| 测试 | 12/12 |' };
  const long = leadReport([{ kind: 'text', text: '结论' }, ...points(4), { kind: 'rule', text: '---' }, table]);
  assert.deepEqual(long.map(unit => unit.lead), [true, false, false, false, false, false, false]);
  assert.equal(long.at(-1).text, table.text, 'the data table is shown whole');
  assert.equal(Object.keys(long[1]).includes('folded'), false, 'no piece is folded');
  const opensWithItem = leadReport(points(6));
  assert.equal(opensWithItem[0].lead, false, 'a report opening with a list has no lead sentence');
  assert.equal(opensWithItem.length, 6);
});
