import { testRun } from './test-output.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import { terminalsSettled, waitFor } from './wait.mjs';
import { startOwnerTerminal } from './mode-switch.mjs';
import { openSettings } from './app-menu-helper.mjs';
import { offlineDesktopEnvironment } from './native-session-smoke.mjs';

const require = createRequire(import.meta.url);
const { createSSHFixture } = require('../tests/helpers/ssh-fixture.cjs');
const { initMemoryTestGit } = require('../tests/helpers/memory-test-repo.cjs');
const { terminalTheme } = require('../src/features/terminal/terminal-theme.ts');
const ansiColors = ['red', 'green', 'blue'].map(key => `rgb(${terminalTheme()[key].slice(1).match(/../g).map(value => parseInt(value, 16)).join(', ')})`);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = await testRun('themes-markdown'), profile = path.join(output, 'profile');
const ssh = await createSSHFixture({ nativeWorker: false });
const projects = ['产品工作台', '等待查看', '工具项目'].map((name, index) => ({ id: randomUUID(), name, path: path.join(output, `project-${index}`), kind: 'local', unread: index === 1 ? 1 : 0, lastCompletedAt: index ? Date.now() : null, restore: { terminal: false, codex: false } }));
await fs.mkdir(profile, { recursive: true });
for (const project of projects) {
  await fs.mkdir(path.join(project.path, 'docs'), { recursive: true });
  initMemoryTestGit(project.path);
}
const content = '# Agentrix\n\n清楚地看见每一个项目，随时接着工作。\n\n## 功能\n\n- **多终端分屏**：保留各自的输入与会话。\n- [x] 编辑文件\n- [ ] 查看结果\n\n> 按 Ctrl+S 保存，未保存的内容也可以预览。\n\n| 功能 | 状态 |\n| --- | --- |\n| 文件编辑 | 可用 |\n| Markdown | 可用 |\n\n```ts\nconst message = "Hello, Agentrix";\nconsole.log(message);\n```\n\n![项目图标](../assets/icon.png)\n\n[打开说明](../note.txt) · [网页链接](https://example.com/docs) · [回到功能](#功能)\n';
for (const directory of [projects[0].path, ssh.project]) {
  await fs.mkdir(path.join(directory, 'assets'), { recursive: true }); await fs.mkdir(path.join(directory, 'docs'), { recursive: true });
  await fs.copyFile(path.join(root, 'assets/icon.png'), path.join(directory, 'assets/icon.png'));
  await fs.writeFile(path.join(directory, 'docs/README.md'), content);
  await fs.writeFile(path.join(directory, 'note.txt'), '普通文本打开即可编辑');
}
// These checks read the terminal's rows as HTML, so the compatible (DOM) renderer draws them; gpu-terminal-smoke covers the GPU one.
// Seed the retired light theme to prove a saved light profile silently drops theme and opens dark with no theme choice in Settings.
await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({
  version: 2, projects,
  settings: { language: 'zh', theme: 'light', terminalRenderer: 'dom', autoSave: false, notifications: false, restoreSessions: false, closeToTray: false },
}));
const env = { ...await offlineDesktopEnvironment(output), AGENTRIX_DATA_DIR: profile,
  CODEX_HOME: await fs.mkdtemp(path.join(output, 'codex-home-')), AGENTRIX_TEST_SSH_CONFIG: ssh.configFile };
// Windows OpenSSH exits before connecting if ProgramData is absent, even with the fixture's explicit config.
if (process.platform === 'win32' && process.env.ProgramData) env.ProgramData = process.env.ProgramData;
const packaged = process.argv.includes('--packaged');
let app, page;
const wallpaperChecks = [];
const state = async () => (await page.evaluate(() => window.agentrix.getState())).value;
async function launch() {
  app = await electron.launch({ executablePath: packaged ? path.join(root, 'release/win-unpacked/Agentrix.exe') : require('electron'), args: packaged ? [] : [root], cwd: root, env });
  page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: null });
  await app.evaluate(({ dialog, shell }, preload) => {
    dialog.showMessageBox = async (_window, options) => ({ response: options.title === '未保存的修改' ? 2 : 1 });
    globalThis.openedMarkdownLinks = [];
    shell.openExternal = async url => { globalThis.openedMarkdownLinks.push(url); };
    process.mainModule.require(preload)(target => globalThis.openedMarkdownLinks.push(target));
  }, path.join(root, 'scripts/smoke-open-preload.cjs'));
  await page.waitForSelector('.project-panel');
}
try {
  await launch();
  const loaded = await state();
  assert.equal('theme' in loaded.settings, false, 'a saved light theme is dropped silently on load');
  assert.equal(loaded.settings.autoSave, false, 'dropping theme leaves the rest of the profile intact');
  assert.equal(loaded.projects.length, projects.length);
  assert.equal(await page.locator('.error-toast').count(), 0);
  const darkLook = () => page.evaluate(() => {
    const style = getComputedStyle(document.querySelector('.app-shell'));
    return { ground: style.backgroundColor, ink: style.color };
  });
  assert.deepEqual(await darkLook(), { ground: 'rgb(16, 16, 16)', ink: 'rgb(242, 242, 242)' });
  await openSettings(page);
  const settingsDialog = page.locator('dialog.settings-dialog');
  await settingsDialog.getByRole('combobox', { name: '终端字重', exact: true }).waitFor();
  assert.equal(await settingsDialog.locator('#settings-appearance input[type="radio"], #settings-appearance fieldset.theme-setting').count(), 0,
    'Appearance offers no theme choice');
  assert.equal(await settingsDialog.getByRole('group', { name: '主题', exact: true }).count(), 0);
  assert.equal(await settingsDialog.getByRole('combobox', { name: '主题', exact: true }).count(), 0);
  await settingsDialog.getByRole('button', { name: '关闭设置', exact: true }).click();
  await settingsDialog.waitFor({ state: 'hidden' });
  const first = page.locator(`[data-project-id="${projects[0].id}"]`);
  const terminalId = await startOwnerTerminal(page, projects[0].id);
  const split = first.locator(`[data-terminal-id="${terminalId}"]`);
  const terminalState = async () => (await state()).projects[0].terminals.find(terminal => terminal.id === terminalId);
  const write = data => page.evaluate(({ id, data }) => window.agentrix.writeTerminal(id, data), { id: terminalId, data });
  await waitFor(async () => (await terminalState())?.shellReady, 'shell ready');
  assert.equal((await terminalState()).ownerShell, true);
  // Small cards show conversations only: the owner's terminal is read in the open project while it prints ANSI output.
  await first.getByRole('button', { name: `进入 ${projects[0].name}`, exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  const paint = "Write-Host (([string][char]27) + '[31mRED ' + ([string][char]27) + '[32mGREEN ' + ([string][char]27) + '[34mBLUE' + ([string][char]27) + '[0m')";
  await write(`Clear-Host; ${paint}\r`);
  const sessionId = (await terminalState()).sessionId;
  await split.waitFor({ state: 'visible' });
  await terminalsSettled(page);
  const colors = () => split.locator('.xterm-rows span').evaluateAll(cells => ['RED', 'GREEN', 'BLUE'].map(label => {
    const cell = cells.find(cell => cell.textContent.trim() === label);
    return cell ? getComputedStyle(cell).color : null;
  }));
  await waitFor(async () => (await colors()).every(Boolean), 'three ANSI labels rendered');
  assert.deepEqual(await colors(), ansiColors);
  await split.locator('.terminal-host').evaluate(node => { globalThis.originalTerminal = node; });
  await write("Write-Output 'PENDING_APPEARANCE_DRAFT'");
  const draftVisible = async () => (await page.evaluate(id => window.agentrix.attachTerminal(id), terminalId)).value.data.includes('PENDING_APPEARANCE_DRAFT');
  await waitFor(draftVisible, 'the PowerShell draft was echoed');
  await page.context().setOffline(true);
  // The grey design has no wallpaper: the window is the one #101010 canvas, offline or not.
  const wallpaper = await page.evaluate(() => ({
    image: getComputedStyle(document.querySelector('.app-shell'), '::after').backgroundImage, ground: getComputedStyle(document.querySelector('.app-shell')).backgroundColor, online: navigator.onLine,
  }));
  assert.equal(wallpaper.online, false); assert.equal(wallpaper.image, 'none'); assert.equal(wallpaper.ground, 'rgb(16, 16, 16)');
  wallpaperChecks.push(wallpaper);
  assert.equal((await terminalState()).sessionId, sessionId);
  assert.ok(await split.locator('.terminal-host').evaluate(node => node === globalThis.originalTerminal));
  assert.deepEqual(await colors(), ansiColors);
  await page.getByRole('button', { name: '返回总览', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  // A finished round not yet seen has the white glow, a soft inset vignette with no hard line, until it is viewed.
  const signal = await page.locator(`[data-project-id="${projects[1].id}"] .panel-signal`).evaluate(node => getComputedStyle(node).boxShadow);
  assert.ok(signal.endsWith(' 0px 0px 32px 2px inset') && !signal.includes('rgb('), `a soft white glow, not a ring: ${signal}`);
  await page.screenshot({ path: path.join(output, 'overview.png') });
  await fs.writeFile(path.join(output, 'wallpapers.json'), JSON.stringify(wallpaperChecks, null, 2));
  await page.context().setOffline(false);
  assert.ok(await draftVisible());
  await first.getByRole('button', { name: `进入 ${projects[0].name}`, exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  await page.locator('.explorer-tabs').getByRole('button', { name: '资源管理器', exact: true }).click();
  await page.getByRole('treeitem', { name: 'docs', exact: true }).click();
  await page.getByRole('treeitem', { name: 'README.md', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '文件编辑器', exact: true });
  await editor.waitFor(); assert.equal(await editor.inputValue(), content);
  // The workbench panel floats one layout gap above the window bottom; the preview fills the panel to its border.
  const previewGeometry = await page.locator('.file-preview').evaluate(node => {
    const box = node.getBoundingClientRect(), layout = getComputedStyle(document.querySelector('.app-shell.focus-mode .workspace-layout'));
    const panel = getComputedStyle(node.closest('.main-workspace'));
    return { gap: innerHeight - box.bottom, expected: parseFloat(layout.paddingBottom) + parseFloat(panel.borderBottomWidth) + parseFloat(getComputedStyle(node).marginBottom), width: innerWidth };
  });
  assert.ok(Math.abs(previewGeometry.gap - previewGeometry.expected) <= 1,
    `preview keeps one layout gap above the window bottom: ${previewGeometry.gap} vs ${previewGeometry.expected}`);
  assert.equal(await editor.evaluate(node => getComputedStyle(node).fontWeight), '400');
  await page.getByRole('button', { name: '预览', exact: true }).click();
  const markdown = page.getByRole('article', { name: 'Markdown 预览', exact: true });
  await markdown.getByRole('heading', { name: 'Agentrix', exact: true }).waitFor();
  assert.equal(await markdown.evaluate(node => getComputedStyle(node).fontWeight), '400');
  assert.equal(await markdown.locator('table tbody tr').count(), 2);
  assert.equal(await markdown.locator('pre code').count(), 1);
  assert.equal(await markdown.locator('input[type="checkbox"][disabled]').count(), 2);
  await waitFor(async () => markdown.getByAltText('项目图标').evaluate(image => image.complete && image.naturalWidth === 256), 'relative Markdown image');
  await page.screenshot({ path: path.join(output, 'markdown.png') });
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const dirtyContent = content.replace('# Agentrix', '# 未保存的预览');
  await editor.fill(dirtyContent);
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await markdown.getByRole('heading', { name: '未保存的预览', exact: true }).waitFor();
  assert.equal(await fs.readFile(path.join(projects[0].path, 'docs/README.md'), 'utf8'), content);
  await markdown.getByRole('heading', { name: '未保存的预览', exact: true }).waitFor();
  await page.screenshot({ path: path.join(output, 'markdown-dirty.png') });
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await editor.inputValue(), dirtyContent);
  const unsafe = dirtyContent + '\n<script>globalThis.mdPwned=true</script>\n<style>html{display:none}</style>\n<iframe src="https://example.com"></iframe>\n<a href="javascript:globalThis.mdPwned=true">危险链接</a>\n<img src="missing.png" onerror="globalThis.mdPwned=true">\n<input autofocus onfocus="globalThis.mdPwned=true">\n';
  await editor.fill(unsafe); await page.getByRole('button', { name: '预览', exact: true }).click();
  await markdown.getByText('危险链接', { exact: true }).waitFor();
  assert.equal(await markdown.locator('script,style,iframe,[onerror],[onfocus],input:not([disabled])').count(), 0);
  assert.equal(await markdown.getByText('危险链接', { exact: true }).getAttribute('href'), null);
  assert.equal(await page.evaluate(() => globalThis.mdPwned), undefined);
  await page.getByRole('button', { name: '编辑', exact: true }).click(); await editor.fill(dirtyContent); await page.keyboard.press('Control+s');
  await waitFor(async () => (await fs.readFile(path.join(projects[0].path, 'docs/README.md'), 'utf8')) === dirtyContent, 'Markdown saved');
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await markdown.getByRole('link', { name: '网页链接', exact: true }).click();
  await waitFor(async () => app.evaluate(() => globalThis.openedMarkdownLinks.includes('https://example.com/docs')), 'external Markdown link');
  await markdown.getByRole('link', { name: '打开说明', exact: true }).click();
  await waitFor(async () => (await editor.inputValue()) === '普通文本打开即可编辑', 'relative file link opens editable text');
  assert.equal(await page.getByRole('button', { name: '编辑', exact: true }).count(), 0);
  await page.getByRole('button', { name: '返回总览', exact: true }).click();
  const remoteId = (await page.evaluate(() => window.agentrix.addSSHProject({ host: 'fixture', path: '/srv/fixture', name: '远程 Markdown' }))).value;
  await waitFor(async () => (await state()).projects.find(item => item.id === remoteId).shellReady, 'remote shell');
  await page.getByRole('button', { name: '进入 远程 Markdown', exact: true }).click();
  await page.locator('.explorer-tabs').getByRole('button', { name: '资源管理器', exact: true }).click();
  await page.getByRole('treeitem', { name: 'docs', exact: true }).click(); await page.getByRole('treeitem', { name: 'README.md', exact: true }).click();
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await waitFor(async () => markdown.getByAltText('项目图标').evaluate(image => image.complete && image.naturalWidth === 256), 'SSH Markdown image');
  await page.getByRole('button', { name: '编辑', exact: true }).click(); await editor.fill('# SSH 保存成功'); await page.keyboard.press('Control+s');
  await waitFor(async () => (await fs.readFile(path.join(ssh.project, 'docs/README.md'), 'utf8')) === '# SSH 保存成功', 'SSH Markdown edit saves');
  await app.close(); app = null;
  await launch();
  assert.equal('theme' in (await state()).settings, false);
  assert.deepEqual(await darkLook(), { ground: 'rgb(16, 16, 16)', ink: 'rgb(242, 242, 242)' });
  await fs.writeFile(path.join(output, 'wallpapers.json'), JSON.stringify(wallpaperChecks, null, 2));
  console.log('PASS: dark look drops saved light theme, offers no theme in Settings, preserves ANSI colors, the needs-you edge, terminal identity and drafts');
  console.log('PASS: automatic editing, local/SSH Markdown render and save, GFM, relative resources and links, and sanitized HTML');
  console.log(`Screenshots: ${output}`);
} catch (error) { if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {}); throw error; }
finally { if (app) await app.close(); await ssh.close(); }
