// Layout faults seen in the real window, each drawn by headless Chromium from the app's own style sheets and the markup its component renders.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };
async function drawnPage(t, body, sheets, scale = 1) {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: scale });
  await page.setContent(`<!doctype html><html lang="zh" data-motion="off"><head><meta charset="utf-8"></head><body>${body}</body></html>`);
  const all = ['shared/styles/themes.css', 'shared/styles/styles.css', ...sheets, 'shared/styles/workbench.css', 'shared/styles/typography.css'];
  for (const sheet of all) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  return page;
}

// The tabs fill their row, so at every width the actions lie under them, over the tree's first row.
const explorer = (agent, git) => `<aside class="focus-sidebar" style="height:400px"><div class="explorer-content">
  <div class="column-top"><button class="column-talk"><span>对话</span></button><button class="icon-button explorer-folder"></button></div>
  <div class="explorer-bar"><div class="explorer-tabs-line"><div class="explorer-tabs"><button><span>Agent</span>${agent}</button><button><span>文件</span></button><button><span>Git</span>${git}</button></div></div>
  <div class="explorer-tools">${'<button class="icon-button"></button>'.repeat(3)}</div></div>
  <div class="file-tree"><button class="tree-row">.git</button><button class="tree-row">src</button></div></div></aside>`;
const count = value => `<span class="explorer-tab-count">${value}</span>`;
const centres = (page, name) => page.locator(name).evaluateAll(nodes => nodes.map(node => { const at = node.getBoundingClientRect(); return [at.left + at.width / 2, at.top + at.height / 2]; }));
const reaches = (page, [x, y], name) => page.evaluate(([x, y, name]) => !!document.elementFromPoint(x, y).closest(name), [x, y, name]);

// The explorer drawn with the tree's own pointer handler, and what its tests read off it.
async function explorerPage(t) {
  const page = await drawnPage(t, '<main></main>', ['features/files/files.css', 'features/files/column-head.css']);
  // The markup is static, so the tree's own pointer handler is put on it by hand.
  const { keepTools } = rendererLoader({ '@phosphor-icons/react': {}, './file-icons': {}, './ExplorerFileActions': {}, './GitPanel': {} }, /^\.{1,2}\//)('src/features/files/ProjectExplorer.tsx');
  await page.evaluate(`document.querySelector('main').addEventListener('pointermove', event => {
    if (event.target.closest('.file-tree')) (${keepTools})(document.querySelector('.explorer-tools'), event); })`);
  const gone = () => page.waitForFunction(() => getComputedStyle(document.querySelector('.explorer-tools')).pointerEvents === 'none');
  const look = () => page.evaluate(() => {
    const box = name => document.querySelector(name).getBoundingClientRect(), tabs = box('.explorer-tabs'), tools = box('.explorer-tools'), row = box('.tree-row');
    const hit = document.elementFromPoint(tools.right - 14, row.top + 1), middle = at => (at.top + at.bottom) / 2;
    return { level: middle(box('.explorer-tools button')) - middle(row),
      gap: box('.file-tree').top - tabs.bottom, wrapped: tools.top >= tabs.bottom, right: tools.right === box('.explorer-bar').right, hit: hit.closest('.explorer-tools') ? 'tools' : 'tree' };
  });
  // Draws the bar at a window width; with `side`, in a sidebar that wide.
  const show = async (width, agent, git, side) => {
    await page.setViewportSize({ width, height: 800 });
    await page.locator('main').evaluate((main, html) => { main.innerHTML = html; }, explorer(agent, git));
    if (side) await page.locator('.focus-sidebar').evaluate((node, side) => { node.style.width = `${side}px`; }, side);
    await page.mouse.move(700, 700); await gone();
    return `${width}px ${agent}${git}${side ? ` in ${side}px` : ''}`;
  };
  return { page, gone, look, show };
}

// Both widths of the sidebar, and one with room for the actions beside the tabs: they stay under them there too.
const sides = [[1500, '', ''], [1080, '', ''], [1500, '', '', 600]];

test('drawn: the file tree stands 8px under the tabs; the actions stand level with the first row at every width, and hidden take no click', browserTest, async t => {
  const { page, gone, look, show } = await explorerPage(t);
  const counts = [['', ''], ['', count(12)], [count(5), count(4)], [count('999+'), count('999+')]];
  for (const [width, agent, git, side] of [...[1500, 1080].flatMap(width => counts.map(tabs => [width, ...tabs])), ...sides.slice(2)]) {
    const name = await show(width, agent, git, side), idle = await look();
    assert.deepEqual([idle.gap, idle.level, idle.right, idle.hit, idle.wrapped], [8, 0, true, 'tree', true], name);
    await page.locator('.explorer-tabs button').first().hover();
    const used = await look();
    assert.deepEqual([used.gap, used.hit], [8, 'tools'], `${name}: shown, they lie over the tree and move nothing`);
    assert.equal(await page.locator('.explorer-tools').evaluate(node => getComputedStyle(node).opacity), '1', name);
    await page.locator('.explorer-tools button').last().hover();
    assert.equal((await look()).hit, 'tools', `${name}: the pointer reaches them`);
    const [row] = await centres(page, '.tree-row');
    for (const tab of await centres(page, '.explorer-tabs button')) {
      await page.mouse.move(...tab); await page.mouse.move(...row);
      assert.deepEqual([await reaches(page, row, '.tree-row'), (await look()).hit], [true, 'tools'], `${name}: just off a tab, the first row's middle is the row’s and the actions are still there`);
      await gone(); assert.equal((await look()).hit, 'tree', `${name}: after the stay the whole row is the row’s, the pointer still on it`);
    }
  }
});

test('drawn: a slow pointer keeps the file actions on its way to them over the first row, and the keyboard brings them out too', browserTest, async t => {
  const { page, gone, look, show } = await explorerPage(t);
  for (const [width, agent, git, side] of sides) {
    const name = await show(width, agent, git, side);
    assert.equal((await look()).wrapped, true, name);
    const tabs = await centres(page, '.explorer-tabs button'), tools = await centres(page, '.explorer-tools button');
    // 1px at a time: straight down on each action, and on the longest slant over the first row, from the first tab to the first action.
    for (const [[fromX, fromY], [x, y]] of [...tools.map(to => [[to[0], tabs[0][1]], to]), [tabs[0], tools[0]]]) {
      await page.mouse.move(700, 700); await gone(); await page.mouse.move(fromX, fromY);
      await page.mouse.move(x, y, { steps: Math.ceil(Math.max(Math.hypot(x - fromX, y - fromY), 1)) });
      assert.ok(await reaches(page, [x, y], '.explorer-tools button'), `${name}: ${fromX},${fromY} to ${x},${y}`);
    }
    await page.mouse.move(700, 700); await gone(); await page.locator('.explorer-tools button').last().focus();
    assert.ok(await reaches(page, tools.at(-1), '.explorer-tools button'), `${name}: the keyboard brings them out too`);
  }
});

test('the sidebar’s bar ends where the file tree starts, and nothing unseen lies over the tree’s first row', () => {
  const sheet = readCss('src/features/files/files.css');
  assertRule(sheet, '.explorer-bar', { margin: '6px var(--space-2) 0' }, 'no negative margin: the tree would cover the bar and end its hover');
  assertRule(sheet, '.explorer-tabs', { margin: '2px 0 var(--space-2)', flex: '1 1 100%' }, 'the tabs fill their row');
  assertRule(sheet, '.explorer-tools', { margin: '0 0 calc(-1 * var(--h-control) - 2px) auto', 'padding-top': '2px', 'pointer-events': 'none' },
    'level with the first row, no height of their own, and no gap between the bar and them');
  assert.deepEqual(sheet.blocks.filter(block => block.selectors.some(selector => selector.includes('.explorer-tools::'))), [], 'a clear bridge over the first row took the click meant for its file');
});

test('the file actions stay a moment after the pointer leaves the bar, seen and clickable, with motion off too, and come at once', () => {
  const sheet = readCss('src/features/files/files.css'), still = { transition: 'opacity 0ms var(--stay), pointer-events 0ms var(--stay) allow-discrete !important' };
  assert.match(sheet.rule('.explorer-tools')['--stay'], /^[2-5]00ms$/, 'a moment, not a state');
  assertRule(sheet, '.explorer-tools', { 'transition-property': 'opacity, pointer-events', 'transition-duration': 'var(--motion-fast), 0ms',
    'transition-delay': 'var(--stay)', 'transition-behavior': 'allow-discrete' }, 'seen and clickable exactly as long; only the opacity moves');
  assertRule(sheet, '.explorer-bar:hover > .explorer-tools', { opacity: '1', 'pointer-events': 'auto', '--stay': '0ms' });
  assertRule(sheet, '.explorer-tools:focus-within', { opacity: '1', 'pointer-events': 'auto', '--stay': '0ms' });
  assertRule(sheet, ':root[data-motion="off"] .explorer-tools', still, 'the stay outlives the rule that stops all motion');
  assert.deepEqual(sheet.rule(':root[data-motion="system"] .explorer-tools', '@media (prefers-reduced-motion: reduce)'), still);
});

test('a pointer that crosses the tree towards the file actions starts their stay again, however slow; any other move lets it run out', t => {
  const { render } = explorerView(t), part = (nodes, name) => nodes.find(node => node.props.className === name);
  render({}).find(node => node.props['aria-label'] === '资源管理器').props.onClick();
  const nodes = render({}), box = { left: 180, right: 268, top: 100, bottom: 134 };
  let stay = ['opacity', 'pointer-events'];
  const parts = stay.map(transitionProperty => ({ transitionProperty, currentTime: 0 }));
  part(nodes, 'explorer-tools').props.ref.current = { getBoundingClientRect: () => box, getAnimations: () => parts.filter(one => stay.includes(one.transitionProperty)) };
  const move = (clientX, clientY, movementX, movementY) => {
    for (const one of parts) one.currentTime = 300;
    part(nodes, 'file-tree').props.onPointerMove({ clientX, clientY, movementX, movementY });
    return parts.map(one => one.currentTime);
  };
  assert.deepEqual(move(100, 104, 1, 0), [0, 0], '1px nearer along the first row');
  assert.deepEqual(move(100, 98, 0, 1), [0, 0], 'down to its height');
  assert.deepEqual(move(200, 160, 0, -1), [0, 0], 'up from the second row');
  assert.deepEqual([move(100, 104, -1, 0), move(100, 110, 0, 1), move(200, 160, 0, 1)], [[300, 300], [300, 300], [300, 300]], 'away, or past them');
  stay = ['opacity'];
  assert.deepEqual(move(100, 104, 1, 0), [300, 300], 'fading, they no longer take the click, so nothing brings them back');
});

test('drawn: the editor’s change bars and deletion notches stand clear of the line numbers, inside the gutter', browserTest, async t => {
  const marks = ['git-added', 'git-modified', 'git-deleted-after', 'git-deleted-before'];
  const page = await drawnPage(t, `<div class="file-editor" style="height:200px"><div class="editor-gutter" style="width:calc(3ch + 30px)"><div>${marks.map((mark, at) =>
    `<span class="${mark}" style="height:24px">${at + 100}</span>`).join('')}</div></div></div>`, ['features/files/files.css']);
  const drawn = await page.evaluate(() => [...document.querySelectorAll('.editor-gutter span')].map(line => {
    const mark = getComputedStyle(line, /deleted/.test(line.className) ? '::after' : '::before'), words = document.createRange(); words.selectNodeContents(line);
    const left = line.getBoundingClientRect().left + parseFloat(mark.left), width = parseFloat(mark.width) + parseFloat(mark.borderLeftWidth);
    return left >= line.closest('.editor-gutter').getBoundingClientRect().left && left + width + 4 <= words.getBoundingClientRect().left;
  }));
  assert.deepEqual(drawn, [true, true, true, true]);
});

test('drawn: with three splits the free fourth place has the panel’s own colour and the lines between the splits stay', browserTest, async t => {
  const slots = '<div class="terminal-slot"><section class="terminal-split"></section></div>'.repeat(3);
  const page = await drawnPage(t, `<div class="focus-mode"><div class="panel-terminal-area terminal-grid has-splits"
    style="width:401px;height:401px;--terminal-columns:2;--terminal-rows:2">${slots}</div></div>`,
    ['features/workspace/workspace.css']);
  const shot = (await page.locator('.terminal-grid').screenshot()).toString('base64');
  const pixels = await page.evaluate(async data => {
    const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height), draw = canvas.getContext('2d'); draw.drawImage(image, 0, 0);
    const probe = document.createElement('i'); document.querySelector('.focus-mode').append(probe);
    const colour = token => { probe.style.color = `var(${token})`; return getComputedStyle(probe).color; };
    const at = (x, y) => { const [r, g, b] = draw.getImageData(x, y, 1, 1).data; return `rgb(${r}, ${g}, ${b})`; };
    return { free: at(300, 300) === colour('--bg-app'), split: at(100, 100) === colour('--bg-app'),
      lines: [[200, 100], [100, 200], [200, 300], [300, 200], [200, 200]].every(([x, y]) => at(x, y) === colour('--divider')),
      edge: at(400, 300) === colour('--bg-app') };
  }, shot);
  assert.deepEqual(pixels, { free: true, split: true, lines: true, edge: true });
});

test('drawn: a task in a reply’s list has its box only; a plain item keeps its dot and a numbered task its number', browserTest, async t => {
  // An item with a box carries the class Markdown.tsx (finish) puts on it.
  const box = '<input type="checkbox" disabled>', task = '<li class="is-task">';
  const page = await drawnPage(t, `<div class="conversation-feed" data-agent="claude"><div class="reading-markdown"><ul>${task}${box} 已做</li>${task}<p>${box} 没做</p></li>
    <li>普通<ul>${task}${box} 子项</li><li>子项</li></ul></li></ul>
    <ol>${task}${box} 一</li></ol></div></div>`, ['features/reading/reading.css']);
  const dots = await page.evaluate(() => [...document.querySelectorAll('ul > li')].map(item => getComputedStyle(item, '::before').display));
  assert.deepEqual(dots, ['none', 'none', 'block', 'none', 'block']);
  assert.equal(await page.locator('ol > li').evaluate(item => getComputedStyle(item).listStyleType), 'decimal');
});

test('drawn: the member window’s steps start under the task’s title and their times end under its tag', browserTest, async t => {
  const step = (kind, words, caret = '') => `<li><div class="member-window-step is-${kind}"><span class="member-window-mark"></span>
    <span class="member-window-step-text">${words}</span><time>07:02</time>
    <span class="member-window-caret">${caret}</span></div></li>`;
  const page = await drawnPage(t, `<div class="member-window is-single" style="width:880px;height:600px"><header class="member-window-head"></header><section class="member-window-main">
    <div class="member-window-top"><div class="member-window-title"><h2>核对界面</h2><span class="member-window-tag">处理中</span></div></div>
    <div class="member-window-body"><div class="member-window-log"><ul class="member-window-steps">${step('say', '说：正在核对窗口。')}
    ${step('done', '读文件', '<svg width="12" height="12"></svg>')}
    <li class="member-window-talk"><div class="room-talk-message"><b>开发</b></div></li></ul></div></div></section></div>`,
  ['features/agents/member-window.css', 'features/room/room-talk.css']);
  const drawn = await page.evaluate(() => {
    const box = node => node.getBoundingClientRect(),
      title = box(document.querySelector('h2')).left, tag = box(document.querySelector('.member-window-tag')).right, all = name => [...document.querySelectorAll(name)].map(box);
    return { starts: [box(document.querySelector('.is-say .member-window-step-text')), box(document.querySelector('.is-done .member-window-mark')),
        box(document.querySelector('.room-talk-message b'))].map(at => at.left - title),
      ends: all('.member-window-step time').map(at => at.right - tag),
      caret: all('.member-window-caret').every((at, index) => at.right < all('.member-window-step time')[index].left) };
  });
  assert.deepEqual(drawn, { starts: [0, 0, 0], ends: [0, 0], caret: true });
});

const named = name => `<span class="usage-name"><svg width="14" height="14"></svg><span>${name}</span></span>`, figure = percent => `<td><b>${percent}%</b> <small>12:34 重置</small></td>`;
const usage = `<table class="usage-table"><thead><tr><th scope="col">已用</th><th scope="col">5 小时</th><th scope="col">每周</th></tr></thead><tbody>
  <tr><th scope="row">${named('Codex')}</th>${figure(100)}${figure(7)}</tr><tr><th scope="row">${named('Antigravity')} <small>Gemini 模型</small></th>${figure(12)}<td>—</td></tr></tbody></table>
  <dl class="usage-more"><div><dt>${named('Claude')}</dt><dd><p>通道 <span>需用原生模式恢复</span></p><p>额度 <span>未知</span></p></dd></div>
  <div><dt>${named('Codex')}</dt><dd><p>每月额度 <span><b>40%</b></span></p></dd></div></dl>`;
// The right column as TeamColumn.tsx draws it, its settings open beside it with the usage.
const person = (name, task, time) => `<li><button class="team-person"><span class="team-person-line"><b>${name}</b><span class="activity-routing-hammer"><svg width="14" height="14"></svg></span>
  <time>${time}</time></span><span class="team-person-task">${task}</span></button></li>`;
const pane = `<div class="project-panel has-activity" style="position:relative;height:700px"><aside class="activity-pane"><div class="team-column">
  <div class="team-head"><h3>团队</h3><button class="team-settings-button">设置</button></div>
  <div class="team-pane-list"><section class="team-work-part"><ul>${person('产品经理', '写需求', '1:02:03')}${person('前端', '改结算页', '4:05')}${person('后端', '改接口', '0:09')}</ul></section></div>
  <button class="team-foot"><span>已用</span><span class="team-foot-accounts"><span>Claude <b>85%</b></span><span>Codex <b>42%</b></span></span><svg width="14" height="14"></svg></button>
  <section class="team-settings"><div class="team-pane-list"><div class="team-settings-usage">${usage}</div></div></section></div></aside></div>`;

test('drawn: the right column shows who works whole from its narrowest, in a wider font too, its clocks in line and its rows one distance apart, as the usage beside it', browserTest, async t => {
  const page = await drawnPage(t, pane, ['features/workspace/workspace.css', 'features/agents/activity-pane.css', 'features/agents/team-column.css', 'features/agents/team-work.css']);
  // macOS draws the column's letters about 1px wider than Windows, and Linux has a wide font too: on Windows the spacing stands in for them, elsewhere the font is their own.
  for (const spacing of process.platform === 'win32' ? ['normal', '1px'] : ['normal']) for (const width of [1100, 800, 760]) {
    const drawn = await page.evaluate(([size, spacing]) => {
      document.querySelector('.project-panel').style.width = `${size}px`; document.querySelector('.team-work-part').style.letterSpacing = spacing;
      const box = node => node.getBoundingClientRect(), all = name => [...document.querySelectorAll(name)], sides = (nodes, side) => new Set(nodes.map(node => Math.round(box(node)[side]))).size;
      const steps = nodes => nodes.slice(1).map((node, at) => Math.round(box(node).top - box(nodes[at]).top)), pane = box(document.querySelector('.activity-pane'));
      return { pane: Math.round(pane.width),
        cut: all('.usage-table :is(th, td), dt, dd, .team-person b, .team-person-task').filter(node => node.scrollWidth > node.clientWidth).map(node => node.textContent),
        columns: [sides(all('.usage-table tr > :nth-child(2)'), 'right'), sides(all('.usage-table tr > :nth-child(3)'), 'right'), sides(all('.usage-more dd'), 'left'),
          sides(all('.team-person b, .team-person-task'), 'left'), sides(all('.team-person time'), 'right')],
        even: new Set(steps(all('.team-person'))).size,
        hammers: all('.team-person').map(row => {
          const [name, hammer, time] = ['b', '.activity-routing-hammer', 'time'].map(part => box(row.querySelector(part)));
          return name.right <= hammer.left && hammer.right <= time.left;
        }),
        past: all('.team-person time, .team-person-task, .team-foot svg').filter(node => box(node).right > pane.right - 17).map(node => node.textContent) };
    }, [width, spacing]);
    assert.deepEqual({ ...drawn, pane: 0 }, { pane: 0, cut: [], columns: [1, 1, 1, 1, 1], even: 1, hammers: [true, true, true], past: [] },
      `a ${drawn.pane}px pane, letter spacing ${spacing}`);
  }
  assert.equal(await page.locator('.activity-pane').evaluate(node => node.getBoundingClientRect().width), 284, 'the last was the narrowest');
});

test('drawn: the column’s last line stays one line with one to three accounts at every width, in Chinese and English', browserTest, async t => {
  const foot = (used, names) => `<div class="team-column"><button class="team-foot"><span>${used}</span><span class="team-foot-accounts" data-accounts="${names.length}">${names.map(name =>
    `<span><svg width="14" height="14"></svg><span class="team-foot-name">${name}</span> <b>100%</b></span>`).join('')}</span><svg width="14" height="14"></svg></button></div>`;
  const counts = [['Antigravity'], ['Claude', 'Antigravity'], ['Claude', 'Antigravity', 'Codex']];
  const page = await drawnPage(t, `<main>${['已用', 'Used'].flatMap(used => counts.map(names => foot(used, names))).join('')}</main>`, ['features/agents/team-column.css', 'features/agents/team-work.css']);
  for (const width of [236, 268, 316, 420]) {
    const drawn = await page.evaluate(width => { document.querySelector('main').style.width = `${width}px`; const box = node => node.getBoundingClientRect();
      return [...document.querySelectorAll('.team-foot')].map(foot => { const line = foot.querySelector('.team-foot-accounts'), parts = [...line.children].map(box);
        return box(foot).height <= 48 && parts.every(part => part.top === parts[0].top && part.right <= box(line).right + .5); }); }, width);
    assert.deepEqual(drawn, Array(6).fill(true), `${width}px`);
  }
});

test('a menu’s red words are readable on the menu and on its hovered row', () => {
  assertRule(readCss('src/shared/styles/styles.css'), '.danger-text:not(:disabled)', { color: 'var(--danger-text) !important' });
  const themes = readCss('src/shared/styles/themes.css'), dark = themes.blocks.find(({ properties }) => properties['--danger-text']?.startsWith('#')).properties;
  const workbench = themes.rule('.workspace-layout');
  const value = (set, name) => { const found = set[name]; return found.startsWith('var(') ? value(set, found.slice(4, -1)) : found; };
  const light1 = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map(part => part <= .03928 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4).reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
  const contrast = (a, b) => { const [high, low] = [light1(a), light1(b)].sort((x, y) => y - x); return (high + .05) / (low + .05); };
  for (const [name, set] of [['app', dark], ['workbench', { ...dark, ...workbench }]])
    for (const ground of ['--bg-menu', '--bg-hover', '--bg-selected', '--bg-sidebar'])
      assert.ok(contrast(value(set, '--danger-text'), value(set, ground)) >= 4.5, `${name} on ${ground}`);
});

test('drawn: the guide’s shortcut names each stay on one line beside their keys', browserTest, async t => {
  const { SHORTCUT_ACTIONS, shortcut } = rendererLoader()('src/features/shortcuts/shortcuts.ts');
  const keys = SHORTCUT_ACTIONS.map(({ id, label }) => `<div><dt>${label}</dt><dd><kbd>${shortcut(id)}</kbd></dd></div>`).join('');
  const page = await drawnPage(t, `<div class="guide-body" style="width:474px"><dl class="guide-keys">${keys}</dl></div>`, ['features/settings/settings.css', 'features/guide/guide.css']);
  const drawn = await page.evaluate(() => { const list = document.querySelector('dl'), names = [...list.querySelectorAll('dt')];
    return { wide: list.scrollWidth <= list.clientWidth, lines: new Set(names.map(name => name.offsetHeight)).size, longest: names.map(name => name.textContent).includes('放大或还原当前项目') }; });
  assert.deepEqual(drawn, { wide: true, lines: 1, longest: true });
});

test('drawn: a small picture has 16px around it in the file popup, and one as large as the window still fills it whole', browserTest, async t => {
  const page = await drawnPage(t, '<main></main>', ['features/files/file-popup.css']);
  for (const [width, height, room] of [[64, 48, [16, 16]], [500, 300, [16, 16]], [900, 660, null], [4000, 3000, [0, 0]]]) {
    const drawn = await page.evaluate(async ([w, h]) => {
      const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
      document.querySelector('main').innerHTML = `<div class="file-popup-overlay"><section class="file-popup is-picture"><header class="file-popup-head"><strong>small.png</strong>
        <button class="icon-button"></button></header>
        <div class="file-popup-body"><div class="file-popup-picture"><img src="${canvas.toDataURL()}"></div></div></section></div>`;
      const image = document.querySelector('img'); await image.decode();
      const at = image.getBoundingClientRect(), box = document.querySelector('.file-popup-picture').getBoundingClientRect(),
        popup = document.querySelector('.file-popup').getBoundingClientRect();
      return { room: [at.top - box.top, box.bottom - at.bottom].map(Math.round), whole: at.top >= box.top - 1 && at.bottom <= box.bottom + 1 && at.left >= box.left - 1 && at.right <= box.right + 1,
        ratio: Math.abs(at.width / at.height - w / h) < .02, inside: popup.top >= 40 && popup.bottom <= innerHeight - 32 };
    }, [width, height]);
    assert.deepEqual([drawn.whole, drawn.ratio, drawn.inside], [true, true, true], `${width}×${height}`);
    if (room) assert.ok(drawn.room.every((space, at) => Math.abs(space - room[at]) <= 1), `${width}×${height}: ${drawn.room}`);
  }
});
