const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const NOTE = '.terminal-split-body > .native-toast.native-toast-dismissible', NOTED = '.terminal-split-body[data-noted]';

test('the first role’s notice takes a row of its own, and all that lies in the split ends above it', () => {
  const css = readCss('src/shared/styles/styles.css');
  assertRule(css, NOTE, { position: 'relative', inset: 'auto', transform: 'none', 'max-width': 'none', 'anchor-name': '--role-notice' });
  assertRule(css, NOTED, { display: 'flex', 'flex-direction': 'column', 'justify-content': 'flex-end' });
  assertRule(css, `${NOTED} > .reading-view`, { bottom: 'anchor(--role-notice top)' });
  assertRule(css, `${NOTED} > .terminal-host`, { bottom: 'calc(anchor(--role-notice top) + 8px)' });
});

const browser = [process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'), '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(file => file && fs.existsSync(file));

test('drawn: the notice lies over neither the conversation, the message box, the terminal nor a button of the split, however narrow', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browser, timeout: 60000,
}, async t => {
  const window = await require('playwright-core').chromium.launch({ executablePath: browser, headless: true });
  t.after(() => window.close());
  const page = await window.newPage({ viewport: { width: 1600, height: 900 } });
  const split = (width, left) => `<div class="has-splits"><section class="terminal-split" data-tools-near style="position:absolute;top:0;left:${left}px;width:${width}px;height:400px">
    <div class="terminal-split-tools"><span class="terminal-split-grip"></span><button class="icon-button"></button><button class="icon-button"></button></div>
    <div class="terminal-split-body" data-noted="true"><div class="terminal-host"></div><div class="reading-view"><div class="reading-scroll-area"><div class="reading-scroll"></div></div>
      <div class="reading-composer"><textarea></textarea></div></div>
    <div class="native-toast native-toast-dismissible" role="status"><svg width="16" height="16"></svg>${'Roles now run with the same account. '.repeat(3)}<button class="icon-button"></button></div></div>
    <button class="button secondary small terminal-split-restart">Restart</button></section></div>`;
  await page.setContent(`<!doctype html><html data-motion="off"><body>${split(340, 0)}${split(1100, 400)}</body></html>`);
  for (const sheet of ['shared/styles/themes.css', 'shared/styles/typography.css', 'shared/styles/styles.css', 'features/workspace/workspace.css', 'features/reading/reading.css',
    'features/native-session/native-session.css', 'features/native-session/native-panel.css']) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  const splits = await page.evaluate(() => [...document.querySelectorAll('.terminal-split')].map(split => {
    const box = selector => split.querySelector(selector).getBoundingClientRect(), note = box('.native-toast'), body = box('.terminal-split-body');
    return { row: note.bottom === body.bottom && note.width === body.width, top: box('.reading-view').top === body.top, over: ['.reading-view', '.reading-scroll-area', '.reading-composer',
      '.terminal-host', '.terminal-split-tools', '.terminal-split-restart'].filter(part => box(part).bottom > note.top) };
  }));
  for (const split of splits) assert.deepEqual(split, { row: true, top: true, over: [] });
});
