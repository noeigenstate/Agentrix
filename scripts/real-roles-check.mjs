// Walks the role features through real models in one isolated Agentrix instance: a fresh profile (AGENTRIX_DATA_DIR), a small Git
// project in the system temporary folder, and the Claude Code and Codex logins already on this computer, used as they are.
// Every scene asks a one-line task once; a failure is recorded, never retried. Usage: skills/real-cli-verification/SKILL.md.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';
import { withGuiLock } from './gui-lock.mjs';
import { closeMaterialApp } from './material-teardown.mjs';
import { scenes } from './real-roles-check-scenes.mjs';
import { restartScenes } from './real-roles-check-restart.mjs';
import { ipc, roomOf, waitUntil, memoryFacts } from './real-roles-check-room.mjs';
import { writeReport } from './real-roles-check-report.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url))), require = createRequire(import.meta.url);
const allScenes = [...scenes, ...restartScenes];
const help = 'node scripts/real-roles-check.mjs [' + allScenes.map(scene => scene.id).join(' | ') + '] ... [--notes <verdicts.json>] [--report <dir>]\n'
  + 'node scripts/real-roles-check.mjs --rebuild --report <dir> --notes <verdicts.json>   只按人工结论重写结果清单，不再跑场景';

export function options(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { notes: { type: 'string' }, report: { type: 'string' }, rebuild: { type: 'boolean' }, help: { type: 'boolean' } } });
  for (const id of positionals) if (!allScenes.some(scene => scene.id === id)) throw new Error('未知场景 ' + id + '\n' + help);
  if (values.rebuild && !(values.report && values.notes)) throw new Error('--rebuild 需要 --report 和 --notes\n' + help);
  return { ids: positionals.length ? positionals : allScenes.map(scene => scene.id), ...values };
}

// Rewrites a finished run's list with a person's verdicts, without starting the app.
async function rebuild(opts) {
  const dir = path.resolve(opts.report), saved = JSON.parse(await fs.readFile(path.join(dir, 'results.json'), 'utf8'));
  await writeReport({ ...saved, dir, notes: JSON.parse(await fs.readFile(opts.notes, 'utf8')) });
  console.log('结果清单', path.join(dir, 'index.html'));
}

// The environment of the isolated app: this computer's own, so the CLIs find their logins, without the variables and command shims of the
// Agentrix session or Claude Code that started this script.
export function isolatedEnv(inherited, profile, previewUrl) {
  const env = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (/^(AGENTRIX_|CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_ENV_FILE$)/i.test(key)) continue;
    env[key] = /^path$/i.test(key) ? value.split(path.delimiter).filter(dir => !/integration[\\/]shims/i.test(dir)).join(path.delimiter) : value;
  }
  // Real models need the owner's own Codex and Claude logins, so CODEX_HOME is inherited, not isolated.
  // codex-home: real login on purpose (live scenario, run by hand)
  return { ...env, AGENTRIX_DATA_DIR: profile, AGENTRIX_TEST_RESTORE: '1', ...(previewUrl ? { AGENTRIX_DEV_URL: previewUrl } : {}) };
}

export async function sourcePreview(output) {
  const { build, preview } = await import('vite'), outDir = path.join(output, 'renderer');
  await build({ root, configLoader: 'runner', logLevel: 'warn', build: { outDir, emptyOutDir: false } });
  const server = await preview({ root, configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0, open: false } });
  return { url: 'http://127.0.0.1:' + server.httpServer.address().port, close: () => new Promise(resolve => server.httpServer.close(resolve)) };
}

export async function prepare(home) {
  const profile = path.join(home, 'profile'), project = path.join(home, 'project'), id = 'real-roles';
  await fs.mkdir(profile); await fs.mkdir(project);
  const git = args => execFileSync('git', ['-c', 'user.name=check', '-c', 'user.email=check@example.invalid', ...args],
    { cwd: project, windowsHide: true, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  await fs.writeFile(path.join(project, 'README.md'), '# 角色走查\n');
  git(['init', '--quiet']); git(['add', '.']); git(['commit', '--quiet', '-m', 'start']);
  const settings = { language: 'zh', uiZoom: 100, startView: 'workspace', focusAnimation: 'off', activityPane: false, notifications: false,
    sound: false, closeToTray: false, restoreSessions: true, guideVersion: '9.9.9', rolePermissionsNoticeSeen: true };
  await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, settings,
    projects: [{ id, name: '角色走查', path: project, restore: { terminal: false, codex: true } }] }));
  return { profile, project, projectId: id };
}

// Opens the window on the project grid without expanding the project: the lead pane starts its seat's CLI only once the project is expanded,
// so the routing must be written and accepted before `expand`, or the default lead (Claude) starts first and waits on its folder-trust prompt.
export async function launch(ctx) {
  const app = await electron.launch({ executablePath: require('electron'), cwd: root, args: [root], env: ctx.env, timeout: 30000 });
  const identity = await app.evaluate(({ app }) => app.getPath('userData'));
  if (path.relative(ctx.profile, identity) !== '') throw new Error('应用没有用独立的数据目录启动：' + identity);
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  await page.locator('.project-panel').waitFor({ timeout: 30000 });
  const { value: state } = await page.evaluate(() => window.agentrix.getState());
  ctx.terminalId = state.projects[0].terminals[0].id;
  Object.assign(ctx, { app, page, room: roomOf({ page, projectId: ctx.projectId, terminalId: ctx.terminalId }) });
}

export async function expand(ctx) {
  if (!(await ctx.page.locator('.app-shell.focus-mode').count())) await ctx.page.locator('[data-project-id="' + ctx.projectId + '"] .panel-name').click();
}

// The cheapest listed model of each CLI in the isolated app's own catalog: Codex for the lead and writers, Claude for the scoped and
// read-only roles.
export async function chooseModels(ctx) {
  const seats = await waitUntil(async () => {
    const value = await ipc(ctx.page, 'refreshRouting', ctx.projectId, ctx.terminalId, 'manual');
    return value?.catalog?.some(row => row.model.startsWith('gpt-')) && value.catalog.some(row => row.model.startsWith('claude-')) ? value : null;
  }, { timeout: 90000, every: 5000 });
  if (!seats) throw new Error('90 秒内没有读到 Claude Code 和 Codex 的模型目录');
  const usable = prefix => seats.catalog.filter(row => row.model.startsWith(prefix) && row.available !== false && row.listed !== false)
    .sort((a, b) => (a.rank ?? 9) - (b.rank ?? 9));
  const claude = usable('claude-').find(row => /haiku/.test(row.model)) ?? usable('claude-')[0];
  return { codex: usable('gpt-')[0]?.model, claude: claude?.model };
}

// Writes the fixture routing with the chosen models into the project and accepts it as the owner would in the review notice.
export async function applyRouting(ctx, conductor) {
  const text = (await fs.readFile(new URL('../tests/fixtures/real-roles/routing.json', import.meta.url), 'utf8'))
    .replaceAll('{codex}', ctx.models.codex).replaceAll('{claude}', ctx.models.claude);
  const config = JSON.parse(text);
  if (!conductor) delete config.conductor;
  await fs.mkdir(path.join(ctx.project, '.agentrix'), { recursive: true });
  await fs.writeFile(path.join(ctx.project, '.agentrix', 'routing.json'), JSON.stringify(config, null, 2) + '\n');
  const seen = await waitUntil(async () => {
    const value = await ipc(ctx.page, 'refreshRouting', ctx.projectId, ctx.terminalId, 'manual');
    return ['pending', 'trusted', 'invalid'].includes(value?.routing?.state) && value.routing.digest ? value : null;
  }, { timeout: 30000 });
  if (seen?.routing.state === 'invalid') throw new Error('路由文件无效：' + JSON.stringify(seen.routing.error));
  if (seen?.routing.state === 'pending') await ipc(ctx.page, 'resolveRouting', ctx.projectId, 'apply', seen.routing.digest);
  return ipc(ctx.page, 'refreshRouting', ctx.projectId, ctx.terminalId, 'manual');
}

// The seats the scenes call that the app marks offline, with its own reason; only the reviewer is offline on purpose. Read once the lead
// runs: before that every Codex seat is offline as no_lead.
async function awaySeats(ctx) {
  const members = await ctx.room.members().catch(() => []);
  return members.filter(item => item.seat !== 'reviewer' && item.presence?.state === 'offline').map(item => item.name + '（' + item.model + '）：'
    + (item.presence.reason ?? '离线') + (item.presence.resetsAt ? '，' + new Date(item.presence.resetsAt).toLocaleString() + ' 恢复' : ''));
}

// Starts the lead's native Codex conversation (or continues it after a restart) and waits until it can take a message. A lead that does not
// start, or a called seat still offline after it did, stops the run with the app's reasons rather than as scenes waiting for roles that cannot run.
async function startLead(ctx, mode) {
  const ready = async () => ['idle', 'ready'].includes((await ctx.room.lead())?.state);
  // A saved Codex conversation is restored by the app itself on start; launching beside it is refused while it starts.
  if (!await waitUntil(ready, { timeout: 20000 })) {
    const refused = await ipc(ctx.page, 'nativeSession.start', ctx.terminalId, { agent: 'codex', ...(mode === 'continue' && { resume: true }) })
      .then(() => null, error => error.message);
    if (!await waitUntil(ready, { timeout: 120000 })) {
      const away = await awaySeats(ctx);
      throw new Error('总指挥的 Codex 对话两分钟内没有就绪' + (refused ? '：' + refused.replace(/。$/, '') : '') + (away.length ? '。离线的角色：' + away.join('；') : ''));
    }
  }
  // A seat's mark settles after its first check (a Claude seat reads not_logged_in until then), so only one still offline after a minute counts.
  if (await waitUntil(async () => (await awaySeats(ctx)).length === 0, { timeout: 60000, every: 3000 })) return;
  throw new Error('这些角色离线，走查跑不了：' + (await awaySeats(ctx)).join('；'));
}

export function contextFor(home, setup, env) {
  const ctx = { ...setup, env, home };
  ctx.restart = async between => {
    await closeMaterialApp(ctx.app);
    await between?.();
    await launch(ctx);
    await expand(ctx);
    await startLead(ctx, 'continue');
  };
  ctx.setConductor = async on => {
    await applyRouting(ctx, on);
    const snap = await ctx.room.lead();
    if (snap?.runtimeSessionId) await ipc(ctx.page, 'nativeSession.newConversation', ctx.terminalId, snap.runtimeSessionId, { stopMembers: true }).catch(() => null);
    await startLead(ctx, 'new');
  };
  return ctx;
}

// One scene with its own recorder: steps with a window screenshot and the records saved beside it, checks, and any error.
async function runScene(ctx, scene, report) {
  const row = { id: scene.id, title: scene.title, expect: scene.expect, steps: [], checks: [], error: null, startedAt: Date.now() };
  report.rows.push(row);
  const rec = {
    check: (name, pass, detail) => row.checks.push({ name, pass: !!pass, detail: detail === undefined ? null : JSON.stringify(detail)?.slice(0, 1200) }),
    step: async (did, { saw = null, state = null } = {}) => {
      const name = `${scene.id}-${row.steps.length + 1}`, screenshot = path.join(report.dir, name + '.png'), record = path.join(report.dir, name + '.json');
      await ctx.page.screenshot({ path: screenshot, timeout: 10000 }).catch(() => null);
      await fs.writeFile(record, JSON.stringify(state, null, 2));
      row.steps.push({ did, saw: saw == null ? null : String(saw).slice(0, 2000), screenshot, record });
    },
  };
  console.log(scene.id, scene.title);
  try { await scene.run(ctx, rec); } catch (error) {
    row.error = error.message;
    await rec.step('出错时的窗口', { state: { error: error.stack } }).catch(() => {});
  }
  row.endedAt = Date.now();
  await fs.writeFile(path.join(report.dir, scene.id + '-memory.json'), JSON.stringify(await memoryFacts(ctx.profile), null, 2)).catch(() => {});
  await writeReport(report);
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) { console.log(help); return; }
  if (opts.rebuild) { await rebuild(opts); return; }
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agx-real-'));
  const report = { dir: opts.report ? path.resolve(opts.report) : path.join(home, 'report'), started: new Date().toISOString(), rows: [],
    notes: opts.notes ? JSON.parse(await fs.readFile(opts.notes, 'utf8')) : {}, source: '当前工作区', models: null, error: null };
  await fs.mkdir(report.dir, { recursive: true });
  console.log('结果清单', path.join(report.dir, 'index.html'));
  let server, ctx;
  try {
    server = await sourcePreview(home);
    ctx = contextFor(home, await prepare(home), null);
    ctx.env = isolatedEnv(process.env, ctx.profile, server.url);
    await withGuiLock('real-roles-check', async () => {
      await launch(ctx);
      ctx.models = report.models = await chooseModels(ctx);
      await applyRouting(ctx, true);
      await expand(ctx);
      await startLead(ctx, 'new');
      for (const scene of allScenes.filter(item => opts.ids.includes(item.id))) await runScene(ctx, scene, report);
    });
  } catch (error) {
    report.error = error.message; console.error(error);
    if (ctx?.page) await ctx.page.screenshot({ path: path.join(report.dir, 'setup-error.png'), timeout: 10000 }).catch(() => {});
  } finally {
    if (ctx?.app) await closeMaterialApp(ctx.app).catch(error => console.error(error.message));
    await server?.close();
    await writeReport(report);
  }
  console.log(report.rows.filter(row => row.result === '通过').length + '/' + report.rows.length + ' 个场景自动检查通过', path.join(report.dir, 'results.json'));
  if (report.error || report.rows.some(row => row.result !== '通过')) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
