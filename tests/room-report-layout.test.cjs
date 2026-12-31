// A role's report and the lead's tables, laid out by Chromium from the room's own components and the app's own styles at the workbench's widths.
// The report (no box) is drawn as the lead's reply is, block by block: the same edges, type, gaps, tags and list dots, and keeps the full width of its words at
// any list depth (in 1.6.11 an @主人 paragraph split them into columns); the decision it leaves keeps its label and words on one line on
// the narrowest window; a short status word in a table is never broken ("Runnin / g"), long cells still wrap, and a table wider than the reply
// scrolls sideways instead of stretching the page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const root = path.resolve(__dirname, '..').replaceAll('\\', '/');
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

// The page: the room's item in the workbench's chain (a project in focus, its reading view and conversation), sized by the test.
const entry = `
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { RoomLiveItem } from '${root}/src/features/room/RoomLive.tsx';
import { AssistantReply } from '${root}/src/features/reading/ConversationFeed.tsx';
import { AgentMark, TimelineStep } from '${root}/src/features/reading/feed-parts.ts';
import { applyLanguage } from '${root}/src/shared/i18n.ts';
import '${root}/src/shared/styles/themes.css';
import '${root}/src/shared/styles/styles.css';
import '${root}/src/shared/styles/typography.css';
import '${root}/src/features/workspace/workspace.css';
applyLanguage('zh');
let mounted;
const Reply = ({ text, facts, at }) => h(TimelineStep, { at, kind: 'agent', agent: 'claude', who: '总指挥', detail: 'Opus 5.6', mark: h(AgentMark, { agent: 'claude' }) },
  h('div', { className: 'reading-turn' }, h('div', { className: 'reading-turn-message' }, h('div', { className: 'reading-turn-item-body' },
    h(AssistantReply, { entry: { id: 'reply', at, role: 'assistant', text }, agent: 'claude', who: '总指挥', projectId: 'p', lead: facts, onError() {} })))));
window.renderFixture = ({ items, width, reply }) => {
  mounted?.unmount();
  mounted = createRoot(document.getElementById('root'));
  const feed = h('div', { className: 'reading-content conversation-feed', 'data-agent': 'claude' },
    items.map(item => h(RoomLiveItem, { key: item.key, item, projectId: 'p', onError: () => {} })), reply && h(Reply, reply));
  mounted.render(h('div', { className: 'app-shell focus-mode' },
    h('div', { className: 'project-panel is-focused', style: { position: 'relative', width: width + 'px', height: '1400px' } },
      h('div', { className: 'reading-view', 'data-agent': 'claude' }, h('div', { className: 'reading-scroll-area' }, h('div', { className: 'reading-scroll' }, feed))))));
};`;

async function bundle() {
  const [{ build }, { default: react }] = await Promise.all([import('vite'), import('@vitejs/plugin-react')]);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-report-layout-'));
  try {
    const result = await build({
      configFile: false, root, cacheDir, logLevel: 'error', mode: 'production',
      plugins: [react(), { name: 'fixture', resolveId: id => id === 'virtual:fixture' ? '\0fixture.jsx' : null, load: id => id === '\0fixture.jsx' ? entry : null }],
      build: { write: false, minify: false, cssCodeSplit: false, target: 'es2022', rollupOptions: { input: 'virtual:fixture', output: { codeSplitting: false } } },
    });
    const output = (Array.isArray(result) ? result[0] : result).output;
    return { js: output.filter(file => file.type === 'chunk').map(file => file.code).join('\n'),
      css: output.filter(file => file.fileName.endsWith('.css')).map(file => file.source).join('\n') };
  } finally { fs.rmSync(cacheDir, { recursive: true, force: true }); }
}

// Shaped like the report the owner saw broken: bold lead-ins, nested bullets four deep, an @主人 question with two options, a heading over a code
// block, a closing line. Its first sentence is nearly as wide as an opening drawn large may be (LEAD_WIDTH, lead-cut.ts).
const report = `查清了：切换总指挥的界面测试超时，是测试用的假 Antigravity 没跟上程序的精简。

- **原因**：这一版里 Antigravity 已经在用选定的模型时，程序不再重复设置一遍；假程序只在"设置"那一步报"已就绪"，于是测试一直等不到。
- **修复**：假程序改为会话建好时就报就绪；测试改查就绪时实际用的模型。
  - **子项**：等待时长没加，检查没放宽。
    - 第三层：嵌套的说明照样读得下去。
      - 第四层：再深一层也不能挤成竖条。
- **验证**：修之前本机重现了同样的超时；修之后切换测试六种情况全过。

@主人 要不要允许改那个假程序文件？
1. 允许：只动测试文件，不动产品代码。
2. 不允许：这项测试先跳过，下一版再修。

### 重跑

\`\`\`sh
npm test
\`\`\`

检查和四组测试全部通过。`;
// The same words as a member's report and as the lead's answer: a list with one inside it, small and large headings, a rule, code, a table and a quote.
const twin = `三处都改好了。\n\n别处改了文件，编辑器会自己换成 \`新内容\`。**没保存的字**不动。\n\n- 第一条\n  - 里层一条\n  - 里层两条\n- 第二条\n\n1. 一\n2. 二\n\n### 小标题\n说明一段。\n\n## 大标题\n又一段。\n\n---\n\n> 引一句\n\n\`\`\`sh\nnpm test\n\`\`\`\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n完。`;
const tables = `最后那项失败查清了，检查正在重跑。

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 原因 | Done | 这一版里，Antigravity 已经在用选定的模型时，程序不再重复设置一遍；假程序只在"设置"那一步报"已就绪"，于是测试一直等不到 |
| 预热功能本身 | Passed | 通信记录显示你这一轮还没结束时，握手和带交接的新会话都已完成；记忆补提取没有拖慢它 |
| 重新检查 | Running | 这一轮只跑 Windows 的打包和全部测试，通过后我打标签发布 |

| a | b | c | d | e | f | g |
| --- | --- | --- | --- | --- | --- | --- |
| electron/features/agy-acp/session-handshake.cjs | Running | src/features/reading/ConversationFeed.tsx | Passed | tests/lead-switch-smoke-fixture.test.cjs | Blocked | scripts/lead-switch-smoke.mjs |`;
const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: null, modelVerified: false, runId: null };
const role = { ...lead, role: 'frontend', seatId: 'frontend', seatName: '前端', runId: 'r1', model: 'gpt-6.2-sol', modelVerified: true };
const at = Date.UTC(2026, 11, 3, 15, 2);
const at2 = at + 120000;
const twinItem = { kind: 'run', key: 'run:r2', at: at2, runId: 'r2', seat: 'frontend', lead, question: null, stop: null, speaker: role, others: 0, current: false, decision: null, dispatch: null,
  handback: { block: { kind: 'handback', runId: 'r2', summary: twin, changedFiles: 0, checks: { passed: 3, failed: 1 }, needsDecision: 0 }, speaker: role, at: at2, mentionsOwner: false } };
const check = (id, failed) => ({ id, phrase: '跑检查', target: id, done: true, failed });
const reply = { text: twin, at: at2, facts: { passed: 3, failed: 1, files: 0, checks: [check('a', false), check('b', false), check('c', false), check('d', true)] } };
const items = [
  { kind: 'run', key: 'run:r1', at, runId: 'r1', seat: 'frontend', lead, question: null, stop: null, speaker: role, others: 0, current: false,
    decision: { block: { kind: 'role-question', runId: 'r1', text: '要不要允许改那个假程序文件？', awaiting: 'lead' }, speaker: role, at, mentionsOwner: false },
    dispatch: { kind: 'dispatch', runId: 'r1', seat: 'frontend', title: '查清并修复', state: 'done', readOnly: false, startedAt: at - 518000, endedAt: at, speaker: role },
    handback: { block: { kind: 'handback', runId: 'r1', summary: report, changedFiles: 3, checks: { passed: 4, failed: 3 }, needsDecision: 1 }, speaker: role, at, mentionsOwner: true } },
  { kind: 'say', key: 'say:1', at: at + 60000, speaker: lead, text: tables, replyTo: null, to: [], deliveries: [], images: [], imagesOmitted: false, mentionsOwner: false },
];

// What the page measures: the report's words and each piece shown in them, each list item shown against the room its depth leaves and its marker,
// the decision's label against its words, the lines each cell's words take, and how wide each table and the conversation are against what they show.
function measure() {
  const width = element => element.getBoundingClientRect().width, shown = element => element.getClientRects().length > 0;
  const lines = element => { const range = document.createRange(); range.selectNodeContents(element); return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size; };
  const body = document.querySelector('.room-report-body');
  // Each list level indents by the list's padding from the Markdown block that holds it; nothing else may take an item's width.
  const room = item => {
    const block = item.closest('.reading-markdown');
    let indent = 0, list = item;
    for (let node = item.parentElement; node && node !== block; node = node.parentElement) if (/^(UL|OL)$/.test(node.tagName)) { indent += parseFloat(getComputedStyle(node).paddingLeft); list = node; }
    return { room: width(list) - indent, indent };
  };
  // A bullet is the list's marker or the dot the conversation draws in ::before (reading.css).
  const bullet = item => item.parentElement.tagName === 'UL' ? [getComputedStyle(item).listStyleType, getComputedStyle(item, '::before').display] : ['none', 'none'];
  const items = [...body.querySelectorAll('li')].filter(shown).map(item => ({ text: item.textContent.slice(0, 8), width: width(item), ...room(item),
    marker: bullet(item) }));
  const parts = [...body.querySelectorAll('.room-report-points .reading-markdown')].filter(shown);
  const label = document.querySelector('.room-report-decide-label').getBoundingClientRect(), words = document.querySelector('.room-report-decide-text').getBoundingClientRect();
  const cells = [...document.querySelectorAll('.reading-markdown td')].map(cell => ({ text: cell.textContent.trim(), lines: lines(cell) }));
  const scroller = document.querySelector('.reading-scroll');
  const lead = document.querySelector('.room-report-lead');
  // The report against the lead's reply under it: the left edges of the name and the words, the widest a line of words may be, and any ground or round corner.
  const steps = [...document.querySelectorAll('.reading-step')], at = element => Math.round(element.getBoundingClientRect().left);
  const look = step => { const words = step.querySelector('.reading-markdown > p'), box = getComputedStyle(step.querySelector('.reading-step-body'));
    return { name: at(step.querySelector('.reading-step-label')), node: at(step.querySelector('.reading-node')), words: at(words), measure: getComputedStyle(words).maxWidth,
      label: getComputedStyle(step.querySelector('.reading-step-label')).textDecorationLine, ground: box.backgroundColor, corner: box.borderRadius, pad: box.padding }; };
  return { looks: steps.map(look), mark: document.querySelector('.room-report-lead p > .reading-room-to:first-child')?.textContent, body: width(body), parts: parts.map(width), items, cells,
    lead: { width: width(lead), lines: lines(lead) },
    decide: { labelBottom: label.bottom, wordsTop: words.top },
    tables: [...document.querySelectorAll('.reading-markdown table')].map(table => ({ scroll: table.scrollWidth, shown: table.clientWidth })),
    page: { scroll: scroller.scrollWidth, shown: scroller.clientWidth } };
}

// Every block of a step's words, tags included, in order: its place from the step's own corner, and its type.
function outline() {
  return [...document.querySelectorAll('.reading-step')].map(step => { const corner = step.querySelector('.reading-step-label').getBoundingClientRect(), node = getComputedStyle(step.querySelector('.reading-node'));
    return [['node', node.backgroundColor, node.boxShadow], ...[...step.querySelectorAll('.reading-step-head > *, .soft-tag, .reading-markdown :is(p, li, h2, h3, hr, table, blockquote, .reading-code, code, strong)')].map(part => {
      const box = part.getBoundingClientRect(), style = getComputedStyle(part), dot = getComputedStyle(part, '::before');
      const inline = /^(CODE|STRONG)$/.test(part.tagName) || part.closest('.reading-step-head');
      return [part.tagName.replace('BUTTON', part.className.startsWith('soft') ? 'TAG' : 'B'), ...inline ? [] : [Math.round(box.left - corner.left), Math.round(box.top - corner.top), Math.round(box.height)],
        style.fontSize, style.lineHeight, style.fontWeight, style.color, style.maxWidth, style.listStyleType, dot.content, dot.width]; })]; });
}

test('a role report keeps its width at every list depth and a table breaks no status word at the workbench widths', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath,
  timeout: 180000,
}, async t => {
  const { chromium } = require('playwright-core');
  const { js, css } = await bundle();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
  } catch (error) {
    if (/spawn EPERM/.test(error.message)) return t.skip('The runner prohibits spawning Chromium.');
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1400, height: 1500 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.stack));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>');
  // The bridge every page of the app has. The page is open already, so an init script would come too late for it.
  await page.evaluate(() => { window.agentrix = new Proxy({}, { get: (_, name) => String(name).startsWith('on') ? () => () => {} : async () => null }); });
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js, type: 'module' });
  await page.waitForFunction(() => typeof window.renderFixture === 'function');
  // A project in focus beside the member column on a wide window, and on the narrowest window the app allows.
  for (const width of [1180, 430]) {
    await page.evaluate(args => window.renderFixture(args), { items, width });
    await page.waitForFunction(() => document.querySelectorAll('.reading-markdown table').length === 2);
    assert.ok(await page.$('.room-report-body'), `${width}px: the report is drawn: ${errors.join('\n')}\n${(await page.innerHTML('#root')).slice(0, 2000)}`);
    const laid = await page.evaluate(measure);
    assert.deepEqual(laid.looks[0], laid.looks[1], `${width}px: the report stands as the lead’s reply does, with no box`);
    assert.equal(laid.mark, '@总指挥', `${width}px: its @ opens the first sentence`);
    // An @主人 paragraph stands apart from the words around it, each the full width of the words, never columns side by side.
    for (const part of [laid.parts[0], laid.parts.at(-1)]) assert.ok(part >= laid.body - 2, `${width}px: the words take the whole width (${part} of ${laid.body})`);
    // The opening shares its row with the counts only while it fits on one line; a longer one takes the row and the counts go under it.
    assert.ok(laid.lead.width >= laid.body - 2, `${width}px: the opening takes the report's whole width (${laid.lead.width} of ${laid.body})`);
    for (const item of laid.items) {
      assert.ok(item.width >= item.room - 2, `${width}px: "${item.text}" keeps the width its depth leaves (${item.width} < ${item.room})`);
      assert.deepEqual([item.indent % 20, item.indent > 0, item.marker[1]], [0, true, item.marker[0] === 'none' && !/^(?:允许|不允许)/.test(item.text) ? 'block' : 'none'], `${width}px: "${item.text}" has the lead's dot and indent`);
    }
    assert.ok(laid.decide.wordsTop < laid.decide.labelBottom, `${width}px: the decision's words start on its label's line`);
    for (const cell of laid.cells.filter(cell => /^[A-Za-z]+$/.test(cell.text))) assert.equal(cell.lines, 1, `${width}px: "${cell.text}" is not broken`);
    if (width === 430) assert.ok(laid.cells.find(cell => cell.text.startsWith('这一版里')).lines > 1, 'a long cell still wraps');
    assert.ok(laid.page.scroll <= laid.page.shown, `${width}px: no table stretches the conversation (${laid.page.scroll} > ${laid.page.shown})`);
    if (width === 430) assert.ok(laid.tables[1].scroll > laid.tables[1].shown, 'a table wider than the reply scrolls sideways');
    await page.evaluate(args => window.renderFixture(args), { items: [twinItem], width, reply });
    await page.waitForFunction(() => document.querySelectorAll('.soft-tag').length === 4);
    const [report, answer] = await page.evaluate(outline);
    assert.ok(answer.length > 25, 'the whole answer is measured');
    assert.deepEqual(report, answer, `${width}px: a member’s report is the lead’s reply, block by block`);
  }
});
