// The project cards' header short of room, their quiet edges, and the word for a round finished the day before.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const workspace = readCss('src/features/workspace/workspace.css');
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };

const { relativeTime, relativeTimeChange } = rendererLoader({ './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]),
  currentLanguage: () => 'zh' } })('src/shared/time.ts');

test('a day later the words are 昨天 only while the calendar agrees, and wake at the midnight that ends it', () => {
  const at = new Date(2030, 4, 4, 11).getTime(), midnight = new Date(2030, 4, 6).getTime();
  assert.equal(relativeTime(at, new Date(2030, 4, 5, 10, 59).getTime()), '23 小时前');
  assert.equal(relativeTime(at, new Date(2030, 4, 5, 11).getTime()), '昨天');
  assert.equal(relativeTimeChange(at, new Date(2030, 4, 5, 11).getTime()), 13 * 3_600_000);
  assert.equal(relativeTime(at, midnight - 1), '昨天');
  assert.equal(relativeTime(at, midnight), new Date(at).toLocaleDateString('zh-CN'));
  assert.equal(relativeTimeChange(at, midnight), null);
});

test('a failed card has a 1px edge, like an unread one', () => {
  assertRule(workspace, '.project-panel.has-error:not(.is-working, .has-unread) .panel-signal', { 'box-shadow': 'inset 0 0 0 1px var(--danger)' });
});

test('drawn: short of room the time goes first and whole, then the branch narrows, and the name keeps 6em', browserTest, async t => {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 300 }, deviceScaleFactor: 1.5 });
  await page.setContent('<!doctype html><html data-motion="off"><body><article class="project-panel"></article></body></html>');
  for (const sheet of ['shared/styles/themes.css', 'shared/styles/styles.css', 'features/workspace/workspace.css', 'shared/styles/typography.css']) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  const look = (width, name, branch) => page.evaluate(([width, name, branch]) => {
    const card = document.querySelector('.project-panel');
    card.style.width = `${width}px`;
    card.innerHTML = `<header class="panel-header"><span class="panel-index">02</span><button class="panel-name"><span>${name}</span><small><svg width="12" height="12"></svg>${branch}</small></button>
      <span class="panel-meta">finished 12 min ago</span><span class="status-badge is-review"><span class="status-dot"></span><svg width="12" height="12"></svg><span>Waiting for you</span></span>
      <div class="panel-menu-anchor"><button class="icon-button"></button></div></header>`;
    const [title, tag, meta, badge, header, button] = ['.panel-name > span', 'small', '.panel-meta', '.status-badge', '.panel-header', '.panel-name'].map(at => card.querySelector(at));
    const words = document.createRange(); words.selectNodeContents(meta);
    const line = button.getBoundingClientRect(), box = tag.getBoundingClientRect(), said = words.getBoundingClientRect();
    return { name: title.clientWidth, whole: title.scrollWidth <= title.clientWidth, branch: box.top < line.bottom ? Math.round(box.width) : 0, branchWhole: tag.scrollWidth <= tag.clientWidth,
      // By the middle of its words: a font whose letters' box is higher than the line (macOS) reaches from the wrapped line into the one shown.
      time: (said.top + said.bottom) / 2 < meta.getBoundingClientRect().bottom, timeWhole: meta.clientWidth >= said.width - 1,
      apart: Math.max(line.right, box.top < line.bottom ? box.right : 0) <= badge.getBoundingClientRect().left && header.scrollWidth <= header.clientWidth };
  }, [width, name, branch]);
  const long = 'feature/idempotent-refunds-with-a-long-branch-name', longName = 'A project with a very long name to see how its title fits';
  const wide = await look(800, 'Payments', long), audit = await look(494, 'Payments', long), short = await look(494, 'Docs', 'main');
  assert.deepEqual([wide.whole, wide.branch, wide.time, wide.timeWhole], [true, 140, true, true]);
  assert.deepEqual([audit.whole, audit.branch, audit.time], [true, 140, false], 'the time leaves, the name and its branch stay');
  assert.deepEqual([short.whole, short.branchWhole, short.time], [true, true, true]);
  for (const width of [385, 420, 494, 560]) {
    const seen = await look(width, longName, long);
    assert.ok(seen.name >= 84 && seen.apart, `${width}: ${JSON.stringify(seen)}`);
    if (width > 385) assert.ok(seen.branch >= 64, `${width}: the branch keeps its first letters beside a long name: ${JSON.stringify(seen)}`);
  }
});
