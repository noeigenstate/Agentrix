import './clipboard-guard.mjs';
import { openPlainTerminal, firstProjectId } from './plain-terminal.mjs';
// macOS desktop check: the app starts a Bash (the default) or zsh terminal through the integration, runs a command,
// keeps macOS window buttons, copies terminal text with ⌘C, and runs a typed codex in the terminal itself, as the CLI (a
// stand-in), opening no conversation. Runs with an isolated profile and its own HOME, so the user's start-up files and
// agents are never touched.
// Usage: node scripts/mac-smoke.mjs [--packaged] [--shell zsh]
import { testRun } from './test-output.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import { waitFor } from './wait.mjs';
import { posixCodexStandIn } from './gui-codex-env.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shellName = process.argv.includes('--shell') ? process.argv[process.argv.indexOf('--shell') + 1] : 'bash';
assert.ok(['bash', 'zsh'].includes(shellName), 'the shell is bash or zsh');
const output = await testRun(`mac-${shellName}`);
const dataDir = path.join(output, 'user-data'), home = path.join(output, 'home'), bin = path.join(home, 'bin');
const project = { id: randomUUID(), name: '中文 项目', path: path.join(output, 'projects', '中文 项目'), unread: 0, seenEvents: [], lastCompletedAt: null };
for (const folder of [dataDir, bin, project.path]) await fs.mkdir(folder, { recursive: true });
// The user's own start-up files put the stand-in codex on PATH. A macOS terminal's Bash is a login shell: it reads
// .bash_profile and leaves .bashrc alone unless that file sources it (this one does not, and .bashrc must stay unread).
await fs.writeFile(path.join(home, '.bash_profile'), 'export PATH="$HOME/bin:$PATH"\n');
await fs.writeFile(path.join(home, '.bashrc'), 'export PG_BASHRC=read\n');
await fs.writeFile(path.join(home, '.zprofile'), 'path=("$HOME/bin" $path)\n');
// A stand-in for Codex; with AGENTRIX_STAND_IN_ECHO set it writes there the arguments it was started with.
await fs.writeFile(path.join(bin, 'codex'), posixCodexStandIn(), { mode: 0o755 });
const echo = async () => { try { return JSON.parse(await fs.readFile(path.join(home, 'codex-echo.json'), 'utf8')); } catch { return null; } };
await fs.writeFile(path.join(dataDir, 'workspace.json'), JSON.stringify({ version: 2, projects: [project], settings: { language: 'zh', ...(shellName === 'zsh' && { shell: 'zsh' }), terminalRenderer: 'dom', autoSave: false, notifications: false, sound: false, announce: false, closeToTray: false, restoreSessions: false } }));

const env = { ...process.env, AGENTRIX_DATA_DIR: dataDir, CODEX_HOME: await fs.mkdtemp(path.join(path.dirname(dataDir), 'codex-home-')), HOME: home, SHELL: '/bin/zsh' }; // The login shell is zsh on purpose: the default terminal is Bash whatever $SHELL says.
for (const name of ['ELECTRON_RUN_AS_NODE', 'AGENTRIX_DEV_URL', 'ZDOTDIR']) delete env[name];
const packaged = process.argv.includes('--packaged');
const executablePath = packaged ? path.join(root, 'release/mac-arm64/Agentrix.app/Contents/MacOS/Agentrix') : require('electron');
const errors = [];
let application, savedClipboard = null;
try {
  application = await electron.launch({ executablePath, args: packaged ? [] : [root], cwd: root, env, timeout: 30000 });
  application.process().stdout.on('data', data => process.stdout.write(data));
  application.process().stderr.on('data', data => { process.stderr.write(data); const text = data.toString(); if (/Uncaught|Error:|failed to load/i.test(text)) errors.push(text); });
  const page = await application.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForSelector('.project-panel', { timeout: 20000 });
  const state = async () => (await page.evaluate(() => window.agentrix.getState())).value.projects[0];

  // macOS draws the window buttons; the page leaves room for them and has none of its own.
  assert.equal(await page.evaluate(() => document.documentElement.dataset.platform), 'darwin');
  assert.equal(await page.locator('.window-actions').isVisible(), false, 'no page-drawn window buttons');
  assert.equal(await page.locator('.titlebar-brand').count(), 0, 'the app menu lives in the system menu bar, not the window');
  // The page draws the path through the projects itself, clear of the window buttons, which stand on the title bar's middle line at its zoom.
  const allProjects = page.locator('.titlebar [data-nav="all"]'), zoom = (await page.evaluate(() => window.agentrix.getState())).value.uiZoom / 100;
  await allProjects.waitFor();
  const wordsAt = await allProjects.evaluate(node => node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft));
  assert.ok(wordsAt * zoom >= 74, `the path starts right of the window buttons: ${wordsAt * zoom}`);
  const buttons = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getWindowButtonPosition());
  assert.deepEqual(buttons, { x: 16, y: Math.round((40 * zoom - 14) / 2) }, 'the window buttons are centred in the title bar');
  assert.deepEqual(await application.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map(item => item.label)), ['Kapelo'], 'the menu bar');
  await page.locator('.titlebar').screenshot({ path: path.join(output, 'titlebar.png') });

  await openPlainTerminal(page, await firstProjectId(page));
  await waitFor(async () => { const value = await state(); return value.terminals[0].status === 'shell' && value.terminals[0].shellReady && value.codexAvailable === true; }, `${shellName} reports its prompt with codex available`);
  assert.equal((await state()).terminals[0].shell, shellName);
  const terminal = page.locator('.project-panel .xterm');
  await terminal.click();
  // Bash must not have read .bashrc; zsh must not have been pointed at another ZDOTDIR.
  const [variable, unset] = shellName === 'zsh' ? ['ZDOTDIR', 'no-zdotdir'] : ['PG_BASHRC', 'no-bashrc'];
  await page.keyboard.type(`echo PG_MAC_$((6*7)) "$LANG" "\${${variable}-${unset}}"`);
  await page.keyboard.press('Enter');
  await waitFor(async () => new RegExp(`PG_MAC_42 \\S+\\.UTF-8 ${unset}`).test(await terminal.innerText()), `the command runs in a UTF-8 ${shellName} that starts nested shells normally`);
  assert.doesNotMatch(await terminal.innerText(), /default interactive shell is now zsh/, 'no deprecation banner');
  await page.screenshot({ path: path.join(output, 'terminal.png') });

  // ⌘A selects the terminal's text and ⌘C copies it; Control+C stays an interrupt.
  savedClipboard = await application.evaluate(({ clipboard }) => clipboard.readText());
  await application.evaluate(({ clipboard }) => clipboard.writeText(''));
  await terminal.click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.press('Meta+c');
  await waitFor(async () => (await application.evaluate(({ clipboard }) => clipboard.readText())).includes('PG_MAC_42'), '⌘C copies the selected terminal text');
  await page.keyboard.type('sleep 30');
  await page.keyboard.press('Enter');
  await new Promise(resolve => setTimeout(resolve, 500));
  await page.keyboard.press('Control+c');
  await page.keyboard.type('echo AFTER_INTERRUPT');
  await page.keyboard.press('Enter');
  await waitFor(async () => /\nAFTER_INTERRUPT/.test(await terminal.innerText()), 'Control+C interrupts the running command');

  // A terminal is the owner's own shell (since beta.8): codex typed here runs in it as the CLI itself, with the typed
  // words, and opens no conversation. The stand-in writes how it was started; Ctrl+C ends it and the prompt comes back.
  await page.keyboard.type(`AGENTRIX_STAND_IN_ECHO="$HOME/codex-echo.json" codex 'PG typed prompt'`);
  await page.keyboard.press('Enter');
  await waitFor(async () => JSON.stringify((await echo())?.argv) === JSON.stringify(['PG typed prompt']), 'typed codex runs in the terminal with its words');
  assert.equal((await state()).terminals[0].nativeMode, null, 'a typed codex opens no conversation');
  await page.keyboard.press('Control+c');
  await page.keyboard.type('echo AFTER_CODEX');
  await page.keyboard.press('Enter');
  await waitFor(async () => /\nAFTER_CODEX/.test(await terminal.innerText()), 'Ctrl+C ends Codex and the prompt comes back');
  assert.equal((await state()).terminals[0].nativeMode, null);
  await page.screenshot({ path: path.join(output, 'terminal-codex.png') });

  // To all projects and back to this one, by the title bar.
  const settled = open => page.waitForFunction(open => !!document.querySelector('.app-shell.focus-mode') === open && !document.querySelector('[data-focus-motion]'), open);
  await allProjects.click(); await settled(false);
  await page.locator('.titlebar [data-nav="back"]').click(); await settled(true);
  assert.equal((await page.locator('.project-path-name').innerText()).trim(), project.name);

  assert.deepEqual(errors, []);
  console.log(`PASS: macOS ${packaged ? 'packaged' : 'development'} app runs a ${shellName} terminal and runs a typed codex in it; screenshots: ${output}`);
} finally {
  if (application) {
    if (savedClipboard !== null) await application.evaluate(({ clipboard }, text) => clipboard.writeText(text), savedClipboard).catch(() => {});
    // Quitting asks about running terminals; the check answers "quit".
    await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); }).catch(() => {});
    await application.close().catch(() => application.process().kill());
  }
}
