import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';
import { withGuiLock } from './gui-lock.mjs';
import { closeMaterialApp } from './material-teardown.mjs';
import { desktopEnvironment } from './native-session-smoke.mjs';
import { measureLayout } from './ui-acceptance-layout.mjs';
import { views } from './ui-acceptance-views.mjs';
import { installFixture, members } from '../tests/fixtures/ui-acceptance.mjs';
import memoryRepo from '../tests/helpers/memory-test-repo.cjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url))), require = createRequire(import.meta.url);
const help = 'node scripts/ui-acceptance.mjs [--executable <app>] [' + Object.keys(views).join(' | ') + '] ...';

export function options(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { executable: { type: 'string' }, help: { type: 'boolean' } } });
  const names = [...new Set(positionals.length ? positionals : Object.keys(views))];
  for (const name of names) if (!Object.hasOwn(views, name)) throw new Error('未知界面 ' + name + '\n' + help);
  return { names, ...values };
}

async function sourcePreview(output) {
  const { build, preview } = await import('vite'), outDir = path.join(output, 'renderer');
  await build({ root, configLoader: 'runner', logLevel: 'warn', build: { outDir, emptyOutDir: false } });
  const server = await preview({ root, configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0, open: false } });
  return { url: 'http://127.0.0.1:' + server.httpServer.address().port, close: () => new Promise(resolve => server.httpServer.close(resolve)) };
}

const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
export const outcome = row => row.error || !row.screenshot || !row.checks.length ? '未验' : row.checks.every(c => c.pass) ? '通过' : '失败';
const viewNames = { mentions: '@ 成员名单', directory: '左侧成员列表', 'member-window': '成员窗口标题栏', stuck: '卡住弹窗',
  memory: '群聊记忆', results: '角色结果摘要', routing: '模型速度', 'picture-mention': '带图 @角色', receipts: '逐角色送达状态', 'native-notice': '原生会话里的报错提示',
  wake: '同事叫醒记录', 'narrow-report': '窄栏里的角色汇报', 'other-windows': '共用尺寸波及的其他窗口', 'reading-width': '对话区宽度' };
const states = { online: '在线', working: '干活中', awaiting: '等你确认', stuck: '卡住', offline: '离线', collapsed: '收起', expanded: '展开', counts: '通过和失败',
  refused: '主进程拒收', undelivered: '回执未送达', sent: '已送达', all: '全部送达', some: '部分送达', none: '全部未送达',
  native: '输入框一行', 'native-tall': '输入框四行', line: '叫醒一行', narrow: '约 420 宽', 'narrow-thumbnail': '约 420 宽 · 缩略图',
  overview: '总览小卡片', settings: '设置', 'file-preview': '文件预览', team: '团队与模型',
  ...Object.fromEntries([1024, 1600, 2560].flatMap(w => [['w' + w, w + ' 宽 · 活动栏隐藏'], ['w' + w + '-pane', w + ' 宽 · 活动栏显示']])),
  'speed-false': '关','speed-true': '快速', 'speed-ultrafast': '极速', 'switch-false': '普通型号 · 关', 'switch-true': '普通型号 · 开',
  ...Object.fromEntries(members.filter(([, , state]) => state === 'stuck').map(([id, name]) => [id + '-esc', name + ' · Esc 关闭后'])),
  ...Object.fromEntries(members.map(([id, name, status, why]) => [id, name + ' · ' + (status === 'unread' ? '未读回复' : why)])) };
async function writeReport(output, report) {
  for (const row of report.rows) row.result = outcome(row);
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
  const rows = report.rows.map(row => {
    const file = row.screenshot && path.basename(row.screenshot);
    const checks = row.checks.map(c => '<li>' + (c.pass ? '✓ ' : '✗ ') + escape(c.name + (c.detail ? ' · ' + c.detail : '')) + '</li>').join('');
    const title = [viewNames[row.view] ?? row.view, states[row.state] ?? row.state, row.theme === 'mono' ? '深色' : '浅色',
      (row.size === 'default' ? '默认窗口 ' : '') + (row.viewport?.join('×') ?? row.size)].join(' / ');
    return '<tr><td>' + escape(title) + '</td><td>' + escape(row.result) + '</td><td>'
      + (file ? '<a href="' + escape(file) + '">' + escape(file) + '</a>' : '') + '</td><td>' + escape(row.error)
      + '<details' + (row.result === '通过' ? '' : ' open') + '><summary>检查项</summary><ul>' + checks + '</ul></details></td></tr>';
  }).join('');
  const html = '<!doctype html><meta charset="utf-8"><title>真实窗口验收</title><style>body{font:16px system-ui;margin:2rem}td,th{padding:.5em;text-align:left;vertical-align:top}</style>'
    + '<h1>真实窗口验收</h1><p>' + escape(report.version) + ' · ' + escape(report.source) + '</p><p>' + escape(report.error) + '</p>'
    + '<details><summary>下次怎么运行</summary><p>在项目根目录运行 <code>node scripts/ui-acceptance.mjs</code>。只看名单时，在末尾加 <code>mentions</code>。'
    + '检查安装版时加 <code>--executable "&lt;应用程序路径&gt;"</code>。</p></details>'
    + '<table><thead><tr><th>界面 / 状态 / 主题 / 窗口</th><th>结果</th><th>应用窗口截图</th><th>检查</th></tr></thead><tbody>' + rows + '</tbody></table>';
  await fs.writeFile(path.join(output, 'index.html'), html);
}

// The shell's own mark: after a start the page also draws an unseen .focus-mode frame for a moment (frame-warmup.ts), which is no open project.
async function focusProject(page, id) {
  const panel = page.locator('[data-project-id="' + id + '"]');
  if (!(await page.locator('.app-shell.focus-mode').count())) await panel.locator('.panel-name').click();
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
}

async function inspect(page, app, projectId, output, report, cell, view) {
  const snap = state => path.join(output, [cell.theme, cell.size, view, state].join('-') + '.png');
  const shot = async (state, locator, fields, extra = [], spec = {}) => {
    await locator.waitFor();
    await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
    const checks = await locator.evaluate(measureLayout, { fields, ...spec });
    const screenshot = snap(state);
    await page.screenshot({ path: screenshot, timeout: 8000 });
    const row = { ...cell, view, state, screenshot, checks: [...checks, ...extra] };
    report.rows.push(row);
    return row;
  };
  try {
    await focusProject(page, projectId);
    await views[view]({ page, app, shot });
  } catch (error) {
    const screenshot = snap('error');
    const captured = await page.screenshot({ path: screenshot, timeout: 3000 }).then(() => screenshot, () => null);
    report.rows.push({ ...cell, view, state: '未完成', screenshot: captured, checks: [], error: error.message });
    console.error(view, error.message);
  }
}

async function themeRun(output, report, opts, theme, previewUrl) {
  const home = await fs.mkdtemp(path.join(output, theme + '-')), profile = path.join(home, 'profile'), project = path.join(home, 'project'), id = randomUUID();
  await fs.mkdir(profile); await fs.mkdir(project); memoryRepo.initMemoryTestGit(project);
  const settings = { language: 'zh', theme, uiZoom: 100, startView: 'workspace', focusAnimation: 'off', activityPane: false,
    notifications: false, sound: false, closeToTray: false, restoreSessions: false, guideVersion: '9.9.9' };
  await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, settings, projects: [{ id, name: '窗口验收', path: project, restore: { terminal: false, codex: false } }] }));
  const env = { ...desktopEnvironment(home), AGENTRIX_DATA_DIR: profile, ...(previewUrl ? { AGENTRIX_DEV_URL: previewUrl } : {}) };
  const args = ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', ...(opts.executable ? [] : [root])];
  const app = await electron.launch({ executablePath: opts.executable ? path.resolve(opts.executable) : require('electron'), cwd: root, args, env, timeout: 25000 });
  try {
    const identity = await app.evaluate(({ app }) => ({ profile: app.getPath('userData'), version: app.getVersion(), name: app.getName() }));
    assert.equal(path.relative(profile, identity.profile), ''); assert.equal(identity.name, 'Agentrix');
    report.version = identity.version;
    const page = await app.firstWindow(), window = await app.browserWindow(page);
    page.setDefaultTimeout(5000);
    await page.locator('.project-panel').waitFor({ timeout: 20000 });
    await installFixture(app, page, id);
    for (const size of ['default', '1024x768']) {
      // A frameless window at a high display scale can get one point less content than asked (1023 for 1024): the shortfall is measured and added once.
      if (size !== 'default') await window.evaluate(win => {
        win.unmaximize(); win.setContentSize(1024, 768);
        const [width, height] = win.getContentSize();
        if (width !== 1024 || height !== 768) win.setContentSize(2048 - width, 1536 - height);
      });
      for (const view of opts.names) {
        // Start each view from the same saved room, including after a failed interaction or an unsaved routing draft.
        await page.reload();
        await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
        if (size !== 'default') await page.waitForFunction(() => innerWidth === 1024 && innerHeight === 768);
        const viewport = await page.evaluate(() => [innerWidth, innerHeight]);
        console.log(theme, size, viewport.join('x'), view);
        await inspect(page, app, id, output, report, { theme, size, viewport }, view);
        await writeReport(output, report);
      }
    }
  } finally { await closeMaterialApp(app); }
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) { console.log(help); return; }
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-ui-'));
  console.log('验收清单', path.join(output, 'index.html'));
  const report = { version: null, source: opts.executable ? path.resolve(opts.executable) : '当前工作区', views: opts.names, rows: [] };
  let server;
  try {
    if (!opts.executable) server = await sourcePreview(output);
    await withGuiLock('ui-acceptance', async () => {
      for (const theme of ['mono', 'light']) await themeRun(output, report, opts, theme, server?.url);
    });
  } catch (error) { report.error = error.message; console.error(error); }
  finally {
    await server?.close();
    for (const theme of ['mono', 'light']) for (const size of ['default', '1024x768']) for (const view of opts.names) {
      if (!report.rows.some(r => r.theme === theme && r.size === size && r.view === view))
        report.rows.push({ theme, size, view, state: '未运行', screenshot: null, checks: [], error: report.error || '未取得截图' });
    }
    await writeReport(output, report);
  }
  console.log(report.rows.length + ' 项，未通过 ' + report.rows.filter(row => row.result !== '通过').length + ' 项', path.join(output, 'results.json'));
  if (report.error || report.rows.some(row => row.result !== '通过')) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
