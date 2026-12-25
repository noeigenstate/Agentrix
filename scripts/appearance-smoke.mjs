import { openPlainTerminal, firstProjectId } from './plain-terminal.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { waitFor, terminalsSettled } from './wait.mjs';
import { testRun } from './test-output.mjs';
import { openSettings } from './app-menu-helper.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), require = createRequire(import.meta.url);
const output = await testRun('appearance'), profile = path.join(output, 'profile'), project = path.join(output, 'project'), home = path.join(output, 'codex-home');
for (const folder of [profile, project, home]) await fs.mkdir(folder);
await fs.writeFile(path.join(project, 'README.md'), '# 外观与字体\n\n中文与 English 0123456789。\n\n```ts\nconst appearance = "dark";\n```\n');
await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({
  version: 2,
  projects: [{ id: 'appearance', name: '外观与字体', path: project, kind: 'local', restore: { terminal: false, codex: false } }],
  settings: {
    language: 'zh', terminalRenderer: 'dom', fontSize: 16, terminalFontFamily: 'Cascadia Code', terminalCjkFontFamily: 'Noto Sans SC',
    restoreSessions: false, closeToTray: false, notifications: false, sound: false, announce: false, shortcuts: { search: 'Ctrl+K' },
  },
}));
const env = { ...process.env, AGENTRIX_DATA_DIR: profile, CODEX_HOME: home }; delete env.ELECTRON_RUN_AS_NODE; delete env.AGENTRIX_DEV_URL;
const errors = [], fontRequests = [], results = { cases: [] }; let app, page;
const state = async () => (await page.evaluate(() => window.agentrix.getState())).value;
async function launch() {
  const packaged = process.env.AGENTRIX_APPEARANCE_EXE;
  app = await electron.launch({ executablePath: packaged || require('electron'), args: packaged ? [] : [root], cwd: root, env }); page = await app.firstWindow(); page.setDefaultTimeout(30000);
  page.on('pageerror', error => errors.push(error.message)); page.on('request', request => { if (request.resourceType() === 'font') fontRequests.push(request.url()); });
  await app.evaluate(({ BrowserWindow, dialog }) => { globalThis.appearanceWindow = BrowserWindow.getAllWindows()[0]; appearanceWindow.setBounds({ x: 180, y: 100, width: 1500, height: 940 }); appearanceWindow.setAlwaysOnTop(true); appearanceWindow.showInactive(); dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.waitForSelector('.project-panel');
}
async function settings(patch) {
  await page.evaluate(patch => window.agentrix.settings(patch), patch);
  await waitFor(async () => { const saved = (await state()).settings; return Object.entries(patch).every(([key, value]) => saved[key] === value); }, 'settings stored'); await page.waitForTimeout(120);
}
async function capture(name) {
  const solidCard = name.endsWith('-solid.png'), expanded = solidCard && await page.locator('.app-shell.focus-mode').count() > 0;
  if (expanded) {
    await page.getByRole('button', { name: '返回总览', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  }
  await app.evaluate(() => { appearanceWindow.show(); appearanceWindow.focus(); });
  await page.waitForTimeout(300);
  const surface = solidCard ? await page.locator('.panel-terminal-area').evaluate(node => {
    const box = node.getBoundingClientRect();
    return { background: getComputedStyle(node).backgroundColor, x: (box.left + 8) / innerWidth, y: (box.top + box.height * .7) / innerHeight };
  }) : null;
  const bytes = await page.screenshot({ animations: 'disabled', timeout: 15000 });
  await fs.writeFile(path.join(output, name), bytes);
  if (surface) {
    assert.equal(surface.background, 'rgb(32, 32, 32)', 'the sampled surface belongs to the overview card');
    const pane = await app.evaluate(({ nativeImage }, { encoded, x, y }) => { const image = nativeImage.createFromBuffer(Buffer.from(encoded, 'base64')), size = image.getSize(), pixels = image.toBitmap(), offset = (Math.floor(size.height * y) * size.width + Math.floor(size.width * x)) * 4; return [pixels[offset + 2], pixels[offset + 1], pixels[offset]]; }, { encoded: bytes.toString('base64'), ...surface });
    assert.deepEqual(pane, [32, 32, 32], 'screenshot must show the flat grey card');
    results.cardSurface = { ...surface, pixels: pane };
  }
  if (expanded) {
    await page.locator('.project-panel .panel-name').click();
    await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
    await terminalsSettled(page);
  }
}
try {
  await launch();
  await openPlainTerminal(page, await firstProjectId(page)); await waitFor(async () => (await state()).projects[0].shellReady, 'real terminal');
  const session = (await state()).projects[0].sessionId;
  const sampleCommand = "Clear-Host; Write-Host 'APPEARANCE CHECK'; Write-Host '中文清晰与 English 0123456789'; "
    + "Write-Host 'const attention = unread || waitingForInput;'; "
    + "Write-Host (([string][char]27)+'[48;2;30;30;30m'+([string][char]27)+'[38;2;255;255;255mTRUECOLOR_SURFACE'+([string][char]27)+'[0m')\r";
  await page.evaluate(command => window.agentrix.writeTerminal('appearance', command), sampleCommand);
  await waitFor(() => page.locator('.xterm-rows').innerText().then(text => text.includes('TRUECOLOR_SURFACE')), 'terminal sample');
  const terminal = await page.locator('.terminal-host').elementHandle();
  for (const renderer of ['gpu', 'dom']) {
    await settings({ terminalRenderer: renderer });
    if (renderer === 'gpu') assert.ok(await page.locator('.xterm canvas').count()); else {
      await page.locator('.xterm-rows').waitFor();
      await waitFor(() => page.evaluate(() => [...document.querySelectorAll('.xterm-rows span')].some(node => node.textContent === 'TRUECOLOR_SURFACE' && getComputedStyle(node).backgroundColor === 'rgb(30, 30, 30)' && getComputedStyle(node).color === 'rgb(255, 255, 255)')), 'truecolor after renderer redraw');
      await waitFor(() => page.evaluate(() => [...document.querySelectorAll('.xterm-rows')].some(node => getComputedStyle(node).fontFamily.includes('Noto Sans SC'))), 'font after renderer redraw');
    }
    const sample = await page.locator('.project-panel').evaluate(node => ({ ink: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor, opacity: getComputedStyle(node).opacity, backdrop: getComputedStyle(node).backdropFilter }));
    assert.equal(sample.opacity, '1'); assert.equal(sample.backdrop, 'none');
    assert.equal(sample.ink, 'rgb(242, 242, 242)');
    assert.equal((await state()).projects[0].sessionId, session); assert.ok(await terminal.evaluate(node => node.isConnected));
    results.cases.push({ renderer, ...sample });
    if (renderer === 'dom') await capture('grey-solid.png');
  }
  await page.evaluate(() => window.agentrix.writeTerminal('appearance', "Write-Output 'APPEARANCE_UNSENT_DRAFT'"));
  await settings({ fontSize: 18, terminalFontWeight: 600, terminalFontFamily: 'Consolas', terminalCjkFontFamily: 'Noto Sans SC' });
  assert.equal((await state()).settings.fontSize, 18);
  await openSettings(page);
  await capture('grey-settings.png');
  // The dark page is opaque: no theme, material, glass background or transparency setting is offered.
  for (const name of ['主题', '界面材质', '玻璃背景', '玻璃透明度模式']) {
    assert.equal(await page.getByRole('combobox', { name, exact: true }).count(), 0, name);
  }
  assert.equal((await state()).settings.fontSize, 18); assert.equal((await state()).settings.terminalFontWeight, 600);
  assert.equal('notifications' in (await state()).settings || 'sound' in (await state()).settings, false); assert.equal((await state()).settings.restoreSessions, false); assert.deepEqual((await state()).settings.shortcuts, { search: 'Ctrl+K' });
  assert.equal((await state()).projects[0].sessionId, session);
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  assert.ok((await page.evaluate(() => window.agentrix.attachTerminal('appearance'))).value.data.includes('APPEARANCE_UNSENT_DRAFT')); await page.evaluate(() => window.agentrix.writeTerminal('appearance', '\x03'));
  const marker = path.join(output, 'after-font-change.done').replaceAll("'", "''");
  await page.evaluate(command => window.agentrix.writeTerminal('appearance', command), "[System.IO.File]::WriteAllText('" + marker + "','ok')\r");
  await waitFor(() => fs.access(path.join(output, 'after-font-change.done')).then(() => true, () => false), 'typing works after font and grid reflow');
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  await page.locator('.explorer-tabs').getByRole('button', { name: '资源管理器', exact: true }).click();
  await page.getByRole('treeitem', { name: 'README.md', exact: true }).click(); await page.locator('.file-preview').waitFor();
  assert.equal(await page.locator('.file-preview').evaluate(node => getComputedStyle(node).opacity), '1'); await page.getByRole('button', { name: '返回总览', exact: true }).click();
  await settings({ language: 'en' }); await openSettings(page, 'Settings');
  await page.getByRole('combobox', { name: 'Interface zoom', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click(); await settings({ language: 'zh' });
  await app.close(); app = null; await launch(); await page.waitForSelector('.project-panel');
  assert.deepEqual(fontRequests, [], 'installed fonts must not trigger font downloads'); assert.deepEqual(errors, []);
  results.checks = ['grey design × renderers', 'no material or transparency settings','truecolor program surfaces preserved', 'font, session, host and draft preserved', 'file preview on the grey canvas', 'English settings', 'restart and no font downloads'];
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2)); console.log('PASS ' + results.cases.length + ' appearance combinations: ' + output);
} catch (error) { await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2)); if (app) await capture('failure.png').catch(() => {}); throw error; }
finally { if (app) await app.close(); }
