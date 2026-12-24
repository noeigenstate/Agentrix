const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { withoutDelivery } = require('../src/features/home/delivery.ts');
const { reportUnits, leadReport, reportParts } = require('../src/features/room/report-units.ts');
const { leadCut, LEAD_SENTENCES, LEAD_WIDTH } = require('../src/features/reading/lead-cut.ts');

// A role's report as the room shows it: split into pieces that are each the role's own Markdown, never rewritten, its opening (one short sentence)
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
test('the opening is the first paragraph’s first sentence; the rest of that paragraph is the next piece, its words kept', () => {
  assert.deepEqual([LEAD_SENTENCES, LEAD_WIDTH], [1, 80]);
  const wall = ['完成：指南已改好，测试角色也收窄了。五个测试只剩边界检查没过。原因是另一个角色的改动。', '按风险派检查：单个开发改完直接交付。', '还没对齐：见待决定事项。'].join('\n');
  const units = leadReport(reportUnits(wall));
  assert.equal(units[0].text, '完成：指南已改好，测试角色也收窄了。', 'one sentence leads');
  assert.equal(units[0].lead, true);
  assert.equal(units[1].text, '五个测试只剩边界检查没过。原因是另一个角色的改动。\n按风险派检查：单个开发改完直接交付。\n还没对齐：见待决定事项。');
  assert.equal(units[1].lead, false);
  const words = string => string.replace(/\s+/g, '');
  assert.equal(words(units.map(unit => unit.text).join('')), words(wall), 'joined again it is the report');
  assert.equal(leadCut('第一句。\n第二行。'), '第一句。'.length, 'a line break ends the opening when it comes first');
  assert.equal(leadCut('“好了。”他说。然后呢？还有。'), '“好了。”'.length, 'closing quotes stay with their sentence');
  assert.equal(leadCut('Fixed it. Tests pass. More here.'), 'Fixed it.'.length);
  assert.equal(leadCut('**已完成。**第二句。'), '**已完成。**'.length, 'bold that closes with its sentence ends it');
  assert.equal(leadCut('**Done.** Tests pass.'), '**Done.**'.length);
  assert.equal(leadCut('改了 `a.b. c` 和 **x。y** 两处。完了。再说。'), '改了 `a.b. c` 和 **x。y** 两处。'.length, 'never inside code or bold');
  assert.equal(leadReport(reportUnits('只有一句。')).length, 1, 'a short report is its opening alone');
});

// The owner saw two full sentences, or one of 90 characters, drawn large over two or three lines: the large words are one short sentence.
test('a sentence too wide for a line leads by its short conclusion, or not at all; its words are kept', () => {
  const shown = text => leadReport(reportUnits(text)).map(unit => [unit.text, unit.lead]), wide = '改'.repeat(40);
  const two = ['已把大字结论收紧成一句话，超长的按冒号拆开。', '检查和相关测试都通过了，没有启动窗口。'];
  assert.deepEqual(shown(two.join('')), [[two[0], true], [two[1], false]], 'two sentences: the first alone');
  const detail = '本次改动把汇报卡的大字结论限制在一句话以内，超出宽度的部分按冒号或分号拆开，后面展开的细节回到普通正文字号，原文没有改动也没有截断，类型检查和相关测试都已经通过。';
  assert.deepEqual(shown(`复查通过（无阻塞缺陷）：${detail}`), [['复查通过（无阻塞缺陷）：', true], [detail, false]], 'the conclusion before the colon');
  const commas = '已经把群聊里角色汇报卡的大字部分改成只显示很短的一句话，后面的内容全部按普通字号显示，没有丢掉任何字。';
  assert.equal(commas.length >= 49, true);
  assert.deepEqual(shown(`${commas}还有。`), [[`${commas}还有。`, false]], 'no colon or semicolon: whole in the normal size');
  assert.deepEqual(shown('Fixed the report card. All tests pass.'), [['Fixed the report card.', true], ['All tests pass.', false]]);
  assert.deepEqual(shown(`Review passed: ${'word '.repeat(20)}end.`)[0], ['Review passed:', true]);
  assert.deepEqual(shown(`**复查通过：**${wide}。`), [['**复查通过：**', true], [`${wide}。`, false]], 'bold that closes with its colon');
  assert.deepEqual(shown(`按钮已经改好；${wide}。`)[0], ['按钮已经改好；', true], 'a semicolon when no colon does');
  // Never inside brackets, quotes, bold, code or a mark, nor outside the widths: 6 to 60 at a colon, 12 to 80 at a semicolon.
  for (const words of [`改好（原因：${wide}）。`, `他说“原因：${wide}”。`, `**原因是：${wide}**。`, `==原因是：${wide}==。`, `好：${wide}。`, `改好；${wide}。`, `${wide.slice(10)}：${wide}。`]) {
    assert.deepEqual(shown(words), [[words, false]]);
  }
  assert.deepEqual(shown(`${wide.slice(1)}。`), [[`${wide.slice(1)}。`, true]], '80 columns lead');
  assert.deepEqual(shown(`${wide}。`), [[`${wide}。`, false]], '82 do not');
  const marked = `==${wide.slice(4)}==[改](docs/a-long-address.md)\`x\`。`;
  assert.deepEqual(shown(marked), [[marked, true]], 'symbols and a link’s address take no width');
  assert.deepEqual([shown(`## ${wide}`), shown(`## ${wide}改`)], [[[`## ${wide}`, true]], [[`## ${wide}改`, false]]], 'a heading by the same width');
});

test('an opening callout, quote or table never leads, however short, and is never cut: it is whole in the normal size', () => {
  const shown = text => leadReport(reportUnits(text)).map(unit => [unit.text, unit.lead]);
  const callout = '> [!WARNING]\n> 不要合并 [补丁](docs/a.md)';
  assert.deepEqual(shown(`${callout}\n\n后文。`), [[callout, false], ['后文。', false]]);
  for (const long of ['> 一句。', '> 一句。\n---', '项 | 结果\n--- | ---\n测试 | 通过', '> [!NOTE]\n> 第一句。第二句。第三句。', '> 第一行\n> 第二行', '| 项 | 结果 |\n| --- | --- |\n| 测试 | 通过 |']) {
    assert.deepEqual(shown(long), [[long, false]]);
  }
});

test('the opening is cut between sentences only, never inside a colour mark, a link, code, a formula or an address', () => {
  for (const [opening, rest] of [['结果是!!失败!!，请看 `日志`。', '还有。'], ['??要保留 $x$ 吗??还没定。', '还有。'], ['++支持 ``C++`` 编译。都过了++。', '还有。'],
    ['!!构建失败。原因不明!!。', '还有。'], ['!!构建失败。!!', '已回退。'], ['见 https://example.org/?q=1 的说明。', '还有。'],
    ['[说明。第一版](a.md)已更新。', '还有。'], ['$n!$ 是阶乘。', '还有。'], ['??要 \\?? 吗。真的??。', '还有。'], ['Works!!', ' 还有。'],
    ['==Done.==', ' More.'], ['++好了.++', ' 还有。'], ['==v1.==已发布。', '还有。']]) {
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

test('a report is its opening and the rest of its words as written, so a list stays one list and an indented block its code', () => {
  for (const [text, lead, rest] of [['好了。\n\n- 一\n- 二\n\n完', '好了。', '- 一\n- 二\n\n完'], ['\n好了。 还有。\r\n续', '好了。', '还有。\n续'], ['## 摘要\n- 一', '## 摘要', '- 一'],
    ['好了。\n\n    run()', '好了。', '    run()'], ['只有一句。', '只有一句。', ''], ['- 一\n- 二', '', '- 一\n- 二'], ['', '', '']]) assert.deepEqual(reportParts(text), { lead, rest }, text);
});

test('复制 and 引用 take the decision the card shows with the report’s words, under its label; without one, the words alone', () => {
  const copied = [], relative = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
  const load = rendererLoader({ './ConversationFeed': { Message: ({ text, children }) => { copied.push(text); return children; } },
    './feed-parts': { FileCards: () => null, Markdown: () => null, CheckTags: () => null, replyFiles: () => [], withoutDelivery } }, relative);
  globalThis.document ??= { documentElement: { dataset: {}, lang: '' } };
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomReport } = load('src/features/room/RoomReport.tsx');
  const draw = (needsDecision, text, words = '做完了。') => renderToStaticMarkup(React.createElement(RoomReport, { name: '前端', words, projectId: 'p', onError() {},
    item: { key: 'run:r', decision: text ? { block: { text } } : null, handback: { block: { needsDecision, summary: '做完了。', checks: { passed: 0, failed: 0 } }, mentionsOwner: false } } }));
  draw(0); draw(1, '放哪里？'); draw(3, '放哪里？'); draw(2);
  assert.deepEqual(copied, ['做完了。', '做完了。\n\n待总指挥决定：\n放哪里？', '做完了。\n\n待总指挥决定 · 另有 2 件：\n放哪里？', '做完了。\n\n2 件事待总指挥决定']);
  const block = '【交付】\n问题：a\n原因：b\n结果：c';
  copied.length = 0;
  draw(0, null, `做完了。\n\n${block}`); draw(1, '放哪里？', `做完了。\n\n${block}`); draw(0, null, block); draw(0, null, '做完了。\n\n【交付】\n问题：a');
  assert.deepEqual(copied, ['做完了。', '做完了。\n\n待总指挥决定：\n放哪里？', block, '做完了。\n\n【交付】\n问题：a'],
    'a complete closing block is not taken; one that is all the report says, or only part of one, stays');
});

test('one type standard: a report takes the lead’s ground, lines and measure, a mark in the opening its ink; a progress line’s none stands out', () => {
  const card = readCss('src/features/room/room-report.css'), flow = readCss('src/features/reading/reading-flow.css');
  assert.deepEqual(card.declarations.filter(({ property }) => property === '--reading-surface' || property.startsWith('background')), [], 'no ground of its own, under it or in it');
  const reply = readCss('src/features/reading/reading.css'), scope = '@scope (.reading-assistant) to (.file-cards)';
  assert.equal(card.rule('.room-report-points :is(.reading-markdown, .reading-plain)')['line-height'], reply.rule('.reading-markdown', scope)['line-height']);
  assert.equal(card.rule('.room-report-points .reading-markdown > :is(h1, h2):not(:first-child)').margin, reply.rule('.reading-markdown :is(h1, h2)', scope).margin);
  assert.deepEqual(card.rule('.room-report-lead .reading-markdown mark.reading-mark'), { color: 'inherit' });
  assertRule(flow, '.reading-assistant.is-progress .reading-markdown :is(strong, a, mark.reading-mark)', { color: 'inherit' });
  assert.equal(flow.rule('.reading-memory-note blockquote'), undefined, 'a callout in a memory note keeps its own look');
  assertRule(flow, '.reading-memory-note blockquote:not(.reading-alert)', { 'white-space': 'pre-wrap' });
  assertRule(readCss('src/features/room/room-talk.css'), '.room-talk-message .reading-markdown :is(h1, h2, h3, h4, h5, h6)', { 'font-size': '1.08em' });
});
