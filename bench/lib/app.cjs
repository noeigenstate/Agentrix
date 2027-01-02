// Drives one isolated Agentrix window, of this checkout (its renderer built first) or of a packaged program (--app): starts it
// with the run's own profile, adds the project, checks its mode, and types the task into the orchestrator's conversation.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');
const { seatsOffLead, leadMismatch } = require('./profile.cjs');
const { driverEnv } = require('./driver.cjs');
const { withoutSeed } = require('./seed.cjs');
const { root, appPathOf } = require('./program.cjs');

const scripts = name => import(require('node:url').pathToFileURL(path.join(root, 'scripts', name)).href);

// `npx vite build` into dist/, which the app loads through agentrix://app/.
function buildRenderer() {
  const result = spawnSync('npx vite build --logLevel warn', { cwd: root, stdio: 'inherit', shell: true, windowsHide: true });
  if (result.status !== 0) throw new Error('npx vite build 失败（退出码 ' + result.status + '）');
}

// A packaged program starts its own main file, so it is given the watch on this driver (electron-entry.cjs) once it runs.
const watchFromInside = (app, watch) => app.evaluate(({ app: self }, { file, pid, note }) => {
  process.mainModule.require(file).watchDriver({ pid, note, quit: () => self.quit(), exit: code => self.exit(code) });
}, { file: path.join(__dirname, 'driver.cjs'), pid: Number(watch.BENCH_DRIVER_PID), note: watch.BENCH_DRIVER_NOTE });

// The window watches this driver and quits when it is gone; the note about it goes into the run's results folder.
async function launchApp(program, profile, resultsDir) {
  const { isolatedEnv } = await scripts('real-roles-check.mjs');
  const watch = driverEnv(resultsDir), env = { ...isolatedEnv(withoutSeed(process.env), profile, null), ...watch };
  const start = program.packaged ? { executablePath: program.path, cwd: profile, args: [] }
    : { executablePath: require('electron'), cwd: root, args: [path.join(__dirname, 'electron-entry.cjs')] };
  const app = await electron.launch({ ...start, env, timeout: 60000 });
  if (program.packaged) await watchFromInside(app, watch);
  const [userData, appPath, version] = await app.evaluate(({ app }) => [app.getPath('userData'), app.getAppPath(), app.getVersion()]);
  if (path.relative(profile, userData) !== '' || path.relative(appPathOf(program), appPath) !== '' || version !== program.version) {
    await app.close().catch(() => {});
    throw new Error('应用没有按预期启动：数据目录 ' + userData + '，应用目录 ' + appPath + '，版本 ' + version);
  }
  const page = await app.firstWindow();
  page.setDefaultTimeout(30000);
  await page.waitForFunction(() => !!window.agentrix?.getState, null, { timeout: 60000 });
  return { app, page };
}

async function closeApp(app) {
  const { closeMaterialApp } = await scripts('material-teardown.mjs');
  await closeMaterialApp(app, 30000);
}

const state = async page => (await page.evaluate(() => window.agentrix.getState())).value;

// Adds the folder as a local project the way the owner does, through the folder picker answered with this folder.
async function addProject(app, page, dir) {
  await app.evaluate(({ dialog }, folder) => {
    globalThis.benchFolderPicker = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, dir);
  let added;
  try { added = await page.evaluate(() => window.agentrix.addProjects()); }
  finally { await app.evaluate(({ dialog }) => { dialog.showOpenDialog = globalThis.benchFolderPicker; delete globalThis.benchFolderPicker; }); }
  const projectId = added?.ok ? added.value?.[0] : null;
  if (!projectId) throw new Error('添加项目失败：' + JSON.stringify(added));
  const { projects } = await state(page);
  if (projects.length !== 1) throw new Error('隔离窗口里应只有这一个项目，实际有：' + projects.map(item => item.path).join('；'));
  const project = projects[0];
  return { projectId, terminalId: project.terminals[0].id };
}

// The project's team as the app resolved it: the mode, its trust and the seats. Mode and lead model must match the run's.
// A new project has no team file of its own (state 'absent'): its team is the profile's template; a file in it must be trusted.
// lead is the orchestrator the run asked for: its model always, and the effort and speed when it names them; with sameModel
// every other enabled seat must run on the lead's model, effort and speed.
async function checkTeam(page, ids, { conductor, projectDir, sameModel = false, lead: wanted }) {
  const { ipc, waitUntil } = await scripts('real-roles-check-room.mjs');
  const seats = await waitUntil(async () => {
    const value = await ipc(page, 'refreshRouting', ids.projectId, ids.terminalId, 'manual');
    return ['trusted', 'absent'].includes(value?.routing?.state) ? value : null;
  }, { timeout: 60000, every: 2000 });
  if (!seats) throw new Error('项目的团队设置 60 秒内没有生效（项目文件没有变成已信任）');
  const filePath = path.join(projectDir, '.agentrix', 'routing.json');
  const file = seats.routing.state === 'trusted' ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
  const lead = seats.effective?.[seats.lead];
  if (seats.conductor !== conductor || file && !!file.conductor !== conductor) {
    throw new Error('指挥家模式不对：应用说 ' + seats.conductor + '，项目文件说 ' + !!file?.conductor + '，应为 ' + conductor);
  }
  const leadOff = leadMismatch(lead, wanted);
  if (leadOff.length) throw new Error('总指挥不是这次运行要的：' + leadOff.join('；'));
  const roles = (seats.roles ?? []).filter(role => role.enabled !== false && role.id !== seats.lead && seats.effective?.[role.id])
    .map(role => ({ seat: role.id, name: role.name, ...seats.effective[role.id] }));
  const off = sameModel ? seatsOffLead(lead, roles) : [];
  if (off.length) throw new Error('有席位没有用总指挥的模型：' + off.map(role => role.seat + ' ' + role.model + ' ' + role.effort + (role.fast ? ' 快速' : '')).join('；'));
  // The same seats are configured in both modes; with the mode off the orchestrator cannot call them.
  return { conductor: seats.conductor, lead: { seat: seats.lead, ...lead }, roles };
}

// Where the owner writes: the small card's box of the orchestrator's conversation that has not started, or that of the Researcher's pane.
const composer = (projectId, researcher) => researcher ? '[data-terminal-id="' + researcher + '"] .reading-composer' : '[data-project-id="' + projectId + '"] .lead-start';

// The project's small card shows the conversation with its message box; nothing is started by showing it.
async function openConversation(page, projectId, researcher = null) {
  const box = page.locator(composer(projectId, researcher) + ' textarea').first();
  await box.waitFor({ state: 'visible', timeout: 60000 });
  return box;
}

// Types the prompt as it is and presses send; the time is taken just before the press.
async function sendPrompt(page, projectId, text, researcher = null) {
  const where = composer(projectId, researcher), box = await openConversation(page, projectId, researcher);
  await box.fill(text);
  const send = page.locator(where + ' .reading-send').first();
  await send.waitFor({ state: 'visible' });
  const at = Date.now();
  await send.click();
  await page.waitForFunction(box => !document.querySelector(box)?.value, where + ' textarea', { timeout: 30000 })
    .catch(() => {});
  return at;
}

async function screenshot(page, file) {
  await page.screenshot({ path: file, timeout: 15000 }).catch(() => null);
  return fs.existsSync(file) ? file : null;
}

module.exports = { root, scripts, buildRenderer, launchApp, closeApp, state, addProject, checkTeam, openConversation, sendPrompt, screenshot };
