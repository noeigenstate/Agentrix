const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

// Pictures of a reply's diagrams, table and callouts in the real window, dark and light, for a person to look at: run only in
// GitHub Actions, as every test that opens a window, and only when AGENTRIX_READING_SHOTS names the folder they go to. Each theme opens its own isolated profile, one window at a time, under the
// GUI lock; the reply is main's snapshot of a finished native turn, as tests/fixtures/ui-acceptance.mjs gives the lead's.
const root = path.resolve(__dirname, '..'), shots = process.env.AGENTRIX_READING_SHOTS;
const at = file => import(pathToFileURL(path.join(root, file)).href);

const everyday = `这一轮把对话区的图表重做了一遍：==流程图按位置自动配色==，表格的++短列不再折行++，!!“宽表格挤成四行”的问题已修好!!，??饼图的配色还要你看一眼??。

\`\`\`mermaid
flowchart LR
  A[收到任务] --> B{要不要画图}
  B -->|要| C[按结构配色]
  B -->|不要| D[原样显示代码]
  C --> E[交回结果]
  D --> E
\`\`\`

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 流程图 | 完成 | 开始绿、结束紫、判断琥珀色，其余蓝色，助手写的颜色不生效 |
| 表格 | 完成 | 长文字列占剩余宽度，短列不折行，真放不下才横向滚动 |

> [!NOTE]
> 所有颜色都来自主题变量，深浅两套各自校对过对比度。

> [!WARNING]
> 图里的类名和样式不会影响窗口其他部分。

\`\`\`mermaid
sequenceDiagram
  participant U as 主人
  participant A as 助手
  U->>A: 发出任务
  A-->>U: 交回结果
  Note over U,A: 全程可追溯
\`\`\``;

const owner = `- **修复与权衡**：现在采用**“全分辨率物理计算 + 轻量化标准网格回传”**的双层策略——所有去噪、掩膜、梯度与质控指标依然严格在 540 × 652 原生分辨率上计算，保证++物理精度一分不丢++；回传给统一运行器的结果则统一清洗为纯标准数值列表，并重采样到紧凑标准网格（64 × 80），==“兼顾传输轻量化与完整物理统计信息”==。

\`\`\`mermaid
flowchart LR
  A[540×652 全分辨率预处理与质控] --> B[完整保留全分辨率指标与物理参数]
  A --> C[紧凑标准网格重采样与数值清洗]
  B --> D[零非法值标准序列化输出]
  C --> D
\`\`\`

#### 📊 修复后统一复验结果

| 验证项目 | 实测指标 / 单位 | 验证结论 |
| --- | --- | --- |
| 默认工况总耗时 | ==0.33 秒== | ++通过++ ✅ |
| 严格序列化耗时 / 输出体积 | ==5 毫秒== / ==469 KB== | ++轻量快速、零非数值++ ✅ |
| 流场信噪比（单帧噪声+条纹） | ==4.48 → 17.42 分贝== | ++提升 12.94 分贝++ ✅ |
| 掩膜几何重合度 / 轴对称相关系数 | ==98.74%== / ==0.9925== | ++八项质控全部达标++ ✅ |
| 安全沙盒静态扫描 | 0 项违规 | ++完全合规++ ✅ |

> [!TIP]
> 4 张计算结果图、6 张论文原文对照图和最新指标都已同步刷新，你现在可以直接在平台里重新点击统一运行验证，看看结果区展示是否顺畅 🚀。`;

// One finished turn of a native session: the owner's line and the reply.
const turn = (projectId, terminalId, reply) => [['session.state', { state: 'idle' }], ['turn.started', { origin: 'user', clientMessageId: 'c1' }],
  ['item.upsert', { kind: 'user-message', status: 'completed', content: { text: '把这次的改动整理一下。', clientMessageId: 'c1' } }, 'u1'],
  ['item.delta', { channel: 'text', text: reply }, 'm1'], ['turn.completed', { status: 'completed', error: null }]]
  .map(([type, payload, itemId = null], index) => ({ schemaVersion: 1, eventId: 'shot-' + index, sequence: index + 1, connectionEpoch: 'shot', provider: 'claude',
    transport: 'claude-sdk', projectId, terminalId, runtimeSessionId: 'shot', providerSessionId: null, runId: null, turnId: 'turn-1', itemId, replay: true, type, payload,
    receivedAtMs: Date.now(), occurredAtMs: Date.now() }));

async function showReply(app, page, projectId, reply) {
  const { value: workspace } = await page.evaluate(() => window.agentrix.getState());
  const terminal = workspace.projects.find(row => row.id === projectId).terminals[0], now = Date.now();
  Object.assign(terminal, { agent: 'claude', status: 'running', cliActive: true, sessionId: null, nativeRuntimeSessionId: 'shot', shellReady: true, ownerShell: false,
    agentStartedAt: now, cliState: { sessionId: 'shot', state: 'idle', phase: 'ready', revision: 1, updatedAt: now } });
  await app.evaluate(({ ipcMain, BrowserWindow }, { workspace, events }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    if (!wc.shotSend) { wc.shotSend = wc.send.bind(wc); wc.send = (channel, ...args) => wc.shotSend(channel, ...(channel === 'workspace:changed' ? [globalThis.shotWorkspace] : args)); }
    globalThis.shotWorkspace = workspace;
    for (const [channel, value] of [['workspace:state', workspace], ['native:snapshot', { lastSequence: events.length, events }], ['terminal:conversation', []]]) {
      ipcMain.removeHandler(channel); ipcMain.handle(channel, () => ({ ok: true, value }));
    }
  }, { workspace, events: turn(projectId, terminal.id, reply) });
  await page.reload();
  const panel = page.locator(`[data-project-id="${projectId}"]`);
  if (!(await page.locator('.focus-mode').count())) await panel.locator('.panel-name').click();
  await page.waitForFunction(count => document.querySelector('.focus-mode') && !document.querySelector('[data-focus-motion]')
    && [...document.querySelectorAll('.reading-diagram')].filter(picture => picture.shadowRoot?.querySelector('svg')).length === count
    && !document.querySelector('.reading-diagram.is-entering'), reply.split('```mermaid').length - 1, { timeout: 30000 });
  await page.mouse.move(2, 2);
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
}

test('the real window shows a reply\'s diagrams, table and callouts in both themes', {
  skip: !githubActions(process.env) && 'Window tests run only in GitHub Actions.', timeout: 240000,
}, async t => {
  if (!shots) { t.skip('Set AGENTRIX_READING_SHOTS to a folder.'); return; }
  const [{ _electron: electron }, { withGuiLock }, { desktopEnvironment }, { closeMaterialApp }, { build, preview }] = await Promise.all([
    import('playwright-core'), at('scripts/gui-lock.mjs'), at('scripts/native-session-smoke.mjs'), at('scripts/material-teardown.mjs'), import('vite')]);
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-reading-shots-')), outDir = path.join(output, 'renderer');
  await fs.mkdir(shots, { recursive: true });
  await build({ root, configLoader: 'runner', logLevel: 'warn', build: { outDir, emptyOutDir: false } });
  const server = await preview({ root, configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0, open: false } });
  try {
    await withGuiLock('reading-shots', async () => {
      for (const theme of ['mono', 'light']) {
        const home = await fs.mkdtemp(path.join(output, theme + '-')), profile = path.join(home, 'profile'), project = path.join(home, 'project'), id = randomUUID();
        await fs.mkdir(profile); await fs.mkdir(project);
        const settings = { language: 'zh', theme, uiZoom: 100, startView: 'workspace', focusAnimation: 'off', activityPane: false, notifications: false, sound: false,
          closeToTray: false, restoreSessions: false, guideVersion: '9.9.9' };
        await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, settings, projects: [{ id, name: '图表', path: project, restore: { terminal: false, codex: false } }] }));
        const env = { ...desktopEnvironment(home), AGENTRIX_DATA_DIR: profile, AGENTRIX_DEV_URL: 'http://127.0.0.1:' + server.httpServer.address().port };
        const app = await electron.launch({ executablePath: require('electron'), cwd: root, env, timeout: 25000, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', root] });
        try {
          assert.equal(path.relative(profile, await app.evaluate(({ app }) => app.getPath('userData'))), '');
          const page = await app.firstWindow(), window = await app.browserWindow(page);
          await page.locator('.project-panel').waitFor({ timeout: 20000 });
          await window.evaluate(win => { win.unmaximize(); win.setContentSize(1280, 1400); });
          for (const [name, reply] of [['everyday', everyday], ...(theme === 'light' ? [['owner', owner]] : [])]) {
            await showReply(app, page, id, reply);
            await page.screenshot({ path: path.join(shots, `${theme}-${name}.png`) });
            await page.locator('.reading-markdown').last().screenshot({ path: path.join(shots, `${theme}-${name}-reply.png`) });
          }
        } finally { await closeMaterialApp(app); }
      }
    });
  } finally { await new Promise(resolve => server.httpServer.close(resolve)); await fs.rm(output, { recursive: true, force: true }).catch(() => {}); }
});
