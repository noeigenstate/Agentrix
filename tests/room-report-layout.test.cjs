// A role's report and the lead's tables, laid out by Chromium from the room's own components and the app's own styles at the workbench's widths.
// The report (layout B, no box) stacks its pieces at the full width of its words at any list depth, with no bullets and no indent (in 1.6.11 an @主人
// paragraph split them into columns and the rest was laid out one character a line); the decision it leaves keeps its label and words on one line on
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
import { applyLanguage } from '${root}/src/shared/i18n.ts';
import '${root}/src/shared/styles/themes.css';
import '${root}/src/shared/styles/styles.css';
import '${root}/src/shared/styles/typography.css';
import '${root}/src/features/workspace/workspace.css';
applyLanguage('zh');
let mounted;
window.renderFixture = ({ items, width }) => {
  mounted?.unmount();
  mounted = createRoot(document.getElementById('root'));
  const feed = h('div', { className: 'reading-content conversation-feed', 'data-agent': 'claude' },
    items.map(item => h(RoomLiveItem, { key: item.key, item, projectId: 'p', onError: () => {} })));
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
// block, a closing line.
const report = `查清了：切换总指挥的界面测试超时，是测试用的假 Antigravity 没跟上程序的一处精简。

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
// The gap between two pieces, by what they are: two points 4px, a new heading 8px, a code block 12px as in a reply.
const pieceGaps = { 'item>item': 4, 'item>text': 4, 'text>item': 4, 'item>heading': 8, 'heading>code': 12, 'code>text': 12 };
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
    let indent = 0;
    for (let node = item.parentElement; node && node !== block; node = node.parentElement) if (/^(UL|OL)$/.test(node.tagName)) indent += parseFloat(getComputedStyle(node).paddingLeft);
    return { room: width(block) - indent, indent };
  };
  // A bullet is the list's marker or the dot the conversation draws in ::before (reading.css).
  const bullet = item => item.parentElement.tagName === 'UL' ? [getComputedStyle(item).listStyleType, getComputedStyle(item, '::before').display] : ['none', 'none'];
  const items = [...body.querySelectorAll('li')].filter(shown).map(item => ({ text: item.textContent.slice(0, 8), width: width(item), ...room(item),
    marker: bullet(item) }));
  const units = [...body.querySelectorAll('.room-report-points > .room-report-unit')].filter(shown), kind = unit => /\bis-(\w+)/.exec(unit.className)[1];
  const gaps = units.slice(1).map((unit, at) => ({ pair: `${kind(units[at])}>${kind(unit)}`,
    gap: Math.round(unit.getBoundingClientRect().top - units[at].getBoundingClientRect().bottom) }));
  const label = document.querySelector('.room-report-decide-label').getBoundingClientRect(), words = document.querySelector('.room-report-decide-text').getBoundingClientRect();
  const cells = [...document.querySelectorAll('.reading-markdown td')].map(cell => ({ text: cell.textContent.trim(), lines: lines(cell) }));
  const scroller = document.querySelector('.reading-scroll');
  const lead = document.querySelector('.room-report-lead'), meta = document.querySelector('.room-report-meta');
  return { body: width(body), pieces: units.map(width), gaps, items, cells,
    lead: { width: width(lead), lines: lines(lead) },
    head: { model: shown(document.querySelector('.reading-step.is-report .reading-step-model')), meta: meta.scrollWidth - meta.clientWidth },
    decide: { labelBottom: label.bottom, wordsTop: words.top },
    tables: [...document.querySelectorAll('.reading-markdown table')].map(table => ({ scroll: table.scrollWidth, shown: table.clientWidth })),
    page: { scroll: scroller.scrollWidth, shown: scroller.clientWidth } };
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
  await page.addInitScript(() => { window.agentrix = new Proxy({}, { get: (_, name) => String(name).startsWith('on') ? () => () => {} : async () => null }); });
  await page.setContent('<!doctype html><html data-theme="dark"><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js, type: 'module' });
  await page.waitForFunction(() => typeof window.renderFixture === 'function');
  // A project in focus beside the member column on a wide window, and on the narrowest window the app allows.
  for (const width of [1180, 430]) {
    await page.evaluate(args => window.renderFixture(args), { items, width });
    await page.waitForFunction(() => document.querySelectorAll('.reading-markdown table').length === 2);
    const laid = await page.evaluate(measure);
    // The pieces stack one under another, each the full width of the words, never columns side by side.
    for (const piece of laid.pieces) assert.ok(piece >= laid.body - 2, `${width}px: a piece takes the words' width (${piece} of ${laid.body})`);
    // The opening shares its row with the counts only while it fits on one line; a longer one takes the row and the counts go under it.
    assert.ok(laid.lead.width >= laid.body - 2, `${width}px: the opening takes the report's whole width (${laid.lead.width} of ${laid.body})`);
    for (const item of laid.items) {
      assert.ok(item.width >= item.room - 2, `${width}px: "${item.text}" keeps the width its depth leaves (${item.width} < ${item.room})`);
      assert.deepEqual([item.indent, ...item.marker], [0, 'none', 'none'], `${width}px: "${item.text}" has no bullet, drawn or listed, and no indent`);
    }
    assert.deepEqual(laid.gaps, laid.gaps.map(({ pair }) => ({ pair, gap: pieceGaps[pair] })), `${width}px: the pieces stand apart by the scale`);
    assert.ok(laid.decide.wordsTop < laid.decide.labelBottom, `${width}px: the decision's words start on its label's line`);
    // A head narrower than 480px drops the model first, so how long the run took and the files it changed are never cut short.
    assert.deepEqual(laid.head, { model: width === 1180, meta: 0 }, `${width}px: the head's model and quiet facts`);
    for (const cell of laid.cells.filter(cell => /^[A-Za-z]+$/.test(cell.text))) assert.equal(cell.lines, 1, `${width}px: "${cell.text}" is not broken`);
    if (width === 430) assert.ok(laid.cells.find(cell => cell.text.startsWith('这一版里')).lines > 1, 'a long cell still wraps');
    assert.ok(laid.page.scroll <= laid.page.shown, `${width}px: no table stretches the conversation (${laid.page.scroll} > ${laid.page.shown})`);
    if (width === 430) assert.ok(laid.tables[1].scroll > laid.tables[1].shown, 'a table wider than the reply scrolls sideways');
  }
});
