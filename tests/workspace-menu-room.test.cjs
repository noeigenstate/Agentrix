// The project's 「···」 button stands over the conversation where the right column folds: the corner tools of the split under it (grip, restart, close) stand beside it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss } = require('./helpers/css-rules.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const browserPath = [process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'), '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(file => file && fs.existsSync(file));
const TOOLS = '.terminal-split-tools', FOLDED = '.focus-mode.has-team-column .project-panel';

test('the tools under the menu button end before it and are centred on its line, with the right column folded and with none', () => {
  const css = readCss('src/features/workspace/workspace.css'), sizes = { '--space-1': 4, '--panel-pad': 12, '--panel-header-height': 40 };
  const px = value => Function(`return ${value.replace(/var\((--[\w-]+)\)/g, (_, name) => sizes[name]).replace(/calc|px/g, '')}`)();
  const button = px(css.rule('.panel-header .icon-button').width), pad = sizes['--panel-pad'], height = px(css.rule(`${TOOLS} .icon-button`).height) + 2 * 2 + 2 * 1;
  const header = css.rule('.focus-mode .panel-header'), lifted = css.rule(`${FOLDED}:not(.has-activity) .panel-header`);
  const states = [
    { tools: css.rule(`${FOLDED}.has-reading:not(.has-activity) ${TOOLS}`, '@media (width < 1200px)'),
      end: pad + px(css.rule(`${FOLDED}:not(.has-activity) .panel-menu-anchor`)['margin-right']), up: parseFloat(lifted.margin) },
    { tools: css.rule(`.focus-mode:not(.has-team-column) .project-panel.has-reading ${TOOLS}`), end: pad + parseFloat(header.padding.split(' ')[1]), up: 0 },
  ];
  for (const { tools, end, up } of states) {
    // From the edge of the splits, which the panel's padding keeps from the panel's.
    assert.equal(px(tools['--beside-menu']), end + button - pad + 4);
    assert.equal(px(tools['--menu-line']) + height / 2, pad + up + sizes['--panel-header-height'] / 2);
  }
  const chip = css.blocks.filter(({ properties }) => '--beside-chip' in properties).map(({ selector }) => selector);
  assert.ok(chip.length === 1 && chip[0].startsWith('.project-panel.has-reading:not(.has-activity) > '), 'the chip takes room only where the header lies over the conversation');
  for (const columns of [1, 2, 3]) {
    const corner = `.terminal-grid:not(.has-positions) > .terminal-slot:nth-child(${columns} of .terminal-slot:not([style*="display: none"])) > .terminal-split > ${TOOLS}`;
    const place = css.rule(corner, `@container style(--terminal-columns: ${columns})`);
    assert.match(place.right, /var\(--beside-menu\b/); assert.match(place.top, /var\(--menu-line\b/);
  }
});

// An expanded project as the window draws it; the first pane is the position not shown.
const drawn = ({ shell, panel, splits, columns, chip }) => `<div class="app-shell focus-mode has-sidebar ${shell}"><div class="titlebar"></div><div class="workspace-layout">
  <aside class="focus-sidebar"></aside><main class="main-workspace"><div class="grid-area"><div class="agentrix" style="--columns:1;--rows:1"><div class="project-slot">
  <article class="project-panel is-focused has-reading ${panel}"><header class="panel-header">
    ${chip ? `<div class="subagent-chip-anchor"><button class="button small subagent-chip">${chip}</button></div>` : ''}
    <div class="panel-menu-anchor"><button class="icon-button"></button></div></header>
  <div class="panel-terminal-area terminal-grid has-splits" style="--terminal-columns: ${columns}; --terminal-rows: ${Math.ceil(splits / columns)};">
    ${Array.from({ length: splits + 1 }, (_, at) => `<div class="terminal-slot" ${at ? '' : 'style="display: none;"'}><section class="terminal-split" data-tools-near><div class="terminal-split-tools">
      <span class="terminal-split-grip"></span><button class="icon-button"></button><button class="icon-button"></button></div><div class="terminal-split-body"></div></section></div>`).join('')}
  </div>${panel ? '<aside class="activity-pane"></aside>' : ''}</article></div></div></div></main></div></div>`;
// What lies at the middle of each tool and of the menu button, when it is not the thing itself. A tool under the open column counts where its split has room beside it.
const covered = () => {
  const pane = document.querySelector('.app-shell.has-team-over .activity-pane')?.getBoundingClientRect().left ?? Infinity;
  const parts = [...document.querySelectorAll('.terminal-split-tools > *')].filter(part => part.closest('.terminal-split').getBoundingClientRect().left + 84 <= pane);
  return [...parts, document.querySelector('.panel-menu-anchor > button')].flatMap(part => {
    const box = part.getBoundingClientRect(), over = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    return !box.width || over === part ? [] : [`${part.className} under ${over?.className}`];
  });
};
test('drawn: every tool of every split and the menu button can be clicked, whatever the right column does', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale,
}, async t => {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage(), sheets = ['shared/styles/themes.css', 'shared/styles/styles.css', 'shared/styles/workbench.css', 'features/files/files.css',
    'features/workspace/workspace.css', 'features/agents/subagent-chip.css', 'shared/styles/typography.css'];
  const states = [['has-team-column', ''], ['', ''], ['has-team-column has-team-over', 'has-activity'], ['has-team-column', 'has-activity']];
  for (const width of [820, 1000, 1024, 1199, 1200, 1280, 1600]) for (const [shell, panel] of states) for (const splits of [2, 4]) for (const chip of ['', 'Sub-agents 12 ● 12']) {
    const over = shell.includes('has-team-over');
    // The column lies over the conversation only where it folds, and beside it only where it does not.
    if (panel && over !== width < 1200) continue;
    const columns = Math.min(Math.ceil(Math.sqrt(splits)), width < 924 ? 1 : 2);
    await page.setViewportSize({ width, height: 800 });
    await page.setContent(`<!doctype html><html lang="zh" data-motion="off"><body>${drawn({ shell, panel, splits, columns, chip })}</body></html>`);
    for (const sheet of sheets) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
    assert.deepEqual(await page.evaluate(covered), [], `${width}px, ${shell || 'no column'} ${panel}, ${splits} splits, ${chip ? 'with' : 'without'} the chip`);
  }
});
