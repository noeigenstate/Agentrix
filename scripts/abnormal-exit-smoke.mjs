// A real Electron window of an isolated profile is killed by its own pid, and opens again by itself: the conversation goes on, a role that was at work is named,
// unsent words and a waiting message are there, a third time it stays closed, and a clean quit takes the watcher along. Every CLI and account is a fixture.
// Windows only: node scripts/abnormal-exit-smoke.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, _electron as electron } from 'playwright-core';
import { desktopEnvironment } from './native-session-smoke.mjs';
import { markStandIn } from './gui-codex-env.mjs';
import { withGuiLock } from './gui-lock.mjs';
import { testRun } from './test-output.mjs';
import { waitFor } from './wait.mjs';

if (process.platform !== 'win32') throw new Error('The app opens itself again on Windows only.');
const require = createRequire(import.meta.url), root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const { createSmokeStages, closeSmokeApplication } = require('../tests/fixtures/claude-sdk-smoke.cjs');
const { initMemoryTestGit } = require('../tests/helpers/memory-test-repo.cjs');
const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32'), powershell = path.join(system, 'WindowsPowerShell/v1.0/powershell.exe');
const IDLE_MS = 20_000, TYPED = 'Unsent words in the box', WAITING = 'This message waits', sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stages = createSmokeStages({ timeoutMs: 90_000, totalMs: 420_000 });

// Every process with its parent, start, memory in KB and CPU time in ms.
function processes() {
  const query = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,PrivatePageCount,WorkingSetSize,KernelModeTime,UserModeTime,'
    + '@{n="Started";e={if($_.CreationDate){$_.CreationDate.ToFileTimeUtc()}}} | ConvertTo-Json -Compress';
  return JSON.parse(execFileSync(powershell, ['-NoProfile', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${query}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 64e6 }))
    .map(row => ({ pid: row.ProcessId, parent: row.ParentProcessId, file: row.ExecutablePath ?? '', started: row.Started, privateKb: Math.round(row.PrivatePageCount / 1024),
      residentKb: Math.round(row.WorkingSetSize / 1024), cpuMs: (row.KernelModeTime + row.UserModeTime) / 10_000 }));
}
function under(all, pid) {
  const children = all.filter(row => row.parent === pid && row.pid !== pid && row.started >= all.find(one => one.pid === pid).started);
  return children.flatMap(row => [row, ...under(all, row.pid)]);
}
const suspend = pid => execFileSync(powershell, ['-NoProfile', '-Command',
  `Add-Type -Namespace N -Name P -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr p);';
  [N.P]::NtSuspendProcess((Get-Process -Id ${pid}).Handle)`], { windowsHide: true });

async function providers(runtime) {
  const bin = path.join(runtime, 'bin'), launcher = path.join(bin, 'claude.exe');
  await fs.mkdir(bin);
  execFileSync(path.join(system, '../Microsoft.NET/Framework64/v4.0.30319/csc.exe'), ['/nologo', '/target:exe', '/out:' + launcher, path.join(root, 'tests/fixtures/lead-switch-launcher.cs')],
    { windowsHide: true, timeout: 25_000 });
  for (const name of ['codex.exe', 'agy.exe']) await fs.copyFile(launcher, path.join(bin, name));
  await markStandIn(bin);
  const git = process.env.PATH.split(path.delimiter).find(folder => folder && existsSync(path.join(folder, 'git.exe')));
  assert.ok(git, 'Git is on the PATH');
  return [bin, git, system].join(path.delimiter);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

async function smoke(runtime, output) {
  const home = path.join(runtime, 'home'), profile = path.join(home, 'profile 资料'), project = path.join(home, 'project'), projectId = randomUUID(), port = await freePort();
  for (const folder of [profile, project]) await fs.mkdir(folder, { recursive: true });
  initMemoryTestGit(project);
  const evidence = path.join(output, 'cli'), updater = path.join(home, 'local', 'agentrix-updater'), mark = path.join(profile, 'open-app.json');
  await fs.mkdir(evidence);
  const env = { ...desktopEnvironment(home), CODEX_HOME: path.join(home, 'codex'), PATH: await providers(runtime), LOCALAPPDATA: path.dirname(updater), TEMP: home, TMP: home,
    AGENTRIX_DATA_DIR: profile, AGENTRIX_TEST_RESTORE: '1', AGENTRIX_TEST_REOPEN: '1', AGENTRIX_TEST_AGENTS: '1', AGENTRIX_FAKE_NODE: process.execPath, AGENTRIX_FAKE_OUTPUT: evidence,
    AGENTRIX_FAKE_CLI: path.join(root, 'tests/fixtures/lead-switch-cli.mjs'), GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: home };
  delete env.Path; delete env.ELECTRON_RUN_AS_NODE; delete env.AGENTRIX_DEV_URL;
  await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, projects: [
    { id: projectId, name: 'Closes and opens', path: project, kind: 'local', restore: { terminal: false, codex: false } },
  ], settings: { language: 'zh', restoreSessions: true, closeToTray: false, notifications: false } }));
  const trace = async name => (await fs.readFile(path.join(evidence, name), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  // The main process of this profile alone, as it wrote itself down. Only such a pid is ever ended here.
  const mainPid = async known => {
    for (const name of (await fs.readdir(profile)).filter(name => name.startsWith('runtime-'))) {
      const { pid } = JSON.parse(await fs.readFile(path.join(profile, name, 'main-process.json'), 'utf8').catch(() => '{}'));
      if (!pid || pid === known) continue;
      try { process.kill(pid, 0); return pid; } catch { /* Of a start before. */ }
    }
    return null;
  };
  let browser, page, pid;
  const connect = async () => {
    await waitFor(async () => { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 2000 }); return true; } catch { return false; } }, 'the window answers');
    await waitFor(async () => (page = browser.contexts()[0]?.pages().find(one => one.url().startsWith('agentrix://app/'))), 'the main window is there');
    await page.locator(`[data-project-id="${projectId}"]`).first().waitFor();
  };
  const box = () => page.locator('.reading-view textarea').first();
  const say = async text => { await box().fill(text); await box().press('Enter'); };
  const watcherOf = all => all.find(row => row.file.toLowerCase().startsWith(updater.toLowerCase()));
  const watching = () => waitFor(() => watcherOf(processes()), 'the watcher is at work');
  const evidenceOf = {};
  async function kill(label) {
    const before = processes(), tree = under(before, pid), old = pid, watcher = watcherOf(before);
    assert.ok(watcher && !tree.some(row => row.pid === watcher.pid), 'the watcher is no child of the app');
    await browser.close().catch(() => {});
    const at = Date.now();
    process.kill(old, 'SIGKILL');
    return { tree, old, label, at, watcher };
  }
  const gone = tree => { const all = processes(); return tree.filter(row => all.some(one => one.pid === row.pid && one.started === row.started)); };
  async function opensAgain({ tree, old, label, at }) {
    await waitFor(async () => (pid = await mainPid(old)), 'the app is open again by itself');
    evidenceOf[label] = { reopenedAfterMs: Date.now() - at, ended: tree.length };
    assert.deepEqual(gone(tree), [], 'nothing the dead app had started is left');
    await connect();
  }

  try {
    await stages.run('open an isolated app', async () => {
      const child = spawn(require('electron'), [`--remote-debugging-port=${port}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost', root], { cwd: root, env, stdio: 'ignore' });
      pid = child.pid;
      await connect();
      await waitFor(async () => (await page.evaluate(() => window.agentrix.getAgents())).value?.claude?.version === '2.1.317', 'the fixture CLIs are found');
    });
    await stages.run('a conversation with a role at work, and words that are not sent', async () => {
      const id = (await page.evaluate(() => window.agentrix.getState())).value.projects[0].terminals[0].id;
      await page.evaluate(async ({ projectId, id }) => {
        const current = await window.agentrix.routingSeats(projectId, id);
        const saved = await window.agentrix.saveRouting('project', projectId, { conductor: true, roles: { orchestrator: { model: 'claude-opus-5-5', effort: 'high' },
          developer: { enabled: true, model: 'gpt-6.2-sol', effort: 'high' } } }, current.routing.digest ?? null);
        if (!saved.ok) throw new Error(JSON.stringify(saved));
      }, { projectId, id });
      const first = page.locator('.lead-start textarea');
      await first.fill('Start the conversation'); await first.press('Enter');
      await page.getByText('Fixture reply to Start the conversation', { exact: true }).first().waitFor();
      await fs.writeFile(path.join(evidence, 'hold-role'), '');
      await say('Start the independent role');
      await waitFor(async () => (await trace('codex-trace.jsonl')).some(event => event.running), 'the role is at work');
      await page.getByText('Fixture reply to Start the independent role', { exact: true }).first().waitFor();
      await box().fill(TYPED);
      await sleep(2500);
    });
    const role = (await trace('codex-trace.jsonl')).find(event => event.running).running;
    await stages.run('measure the watcher', async () => {
      await watching();
      const before = watcherOf(processes());
      await sleep(IDLE_MS);
      const after = watcherOf(processes());
      evidenceOf.watcher = { privateKb: after.privateKb, residentKb: after.residentKb, cpuMsWhileIdle: after.cpuMs - before.cpuMs, idleMs: IDLE_MS, cpuMsInAll: after.cpuMs };
      assert.equal(after.pid, before.pid);
      assert.ok(after.cpuMs - before.cpuMs < 50 && after.residentKb < 20_000, JSON.stringify(evidenceOf.watcher));
    });
    await stages.run('killed: it opens again, the conversation is told once, and the words are in the box', async () => {
      await opensAgain(await kill('first'));
      const notices = async () => (await trace('claude-trace.jsonl')).filter(({ prompt }) => prompt?.startsWith('[Agentrix] Kapelo closed unexpectedly'));
      await waitFor(async () => (await notices()).length, 'the conversation is told');
      assert.match((await notices())[0].prompt, new RegExp(`^\\[Agentrix\\] Kapelo closed unexpectedly and is open again\\. Roles cut off: \\S+ \\(${role}\\)\\. Go on with`));
      const { sessionId } = (await trace('claude-trace.jsonl')).find(({ prompt }) => prompt === 'Start the conversation');
      assert.equal((await notices())[0].sessionId, sessionId, 'in the same conversation');
      await waitFor(async () => await box().inputValue() === TYPED, 'the unsent words are in the box');
      await sleep(3000);
      assert.equal((await notices()).length, 1);
      assert.equal(await page.locator('.workspace-warning').count(), 0);
      evidenceOf.notice = (await notices())[0].prompt;
      await page.screenshot({ path: path.join(output, 'open-again.png') });
      await fs.rm(path.join(evidence, 'hold-role'), { force: true });
    });
    await stages.run('killed with a message its CLI had not read: it is among the unsent ones', async () => {
      await watching();
      const cli = (await trace('claude-wire.jsonl')).findLast(event => event.spawn && event.args.some(arg => arg.includes('stream-json'))).pid;
      suspend(cli);
      await say(WAITING);
      await sleep(2500);
      const told = (await trace('claude-trace.jsonl')).length;
      await opensAgain(await kill('second'));
      await page.getByText(WAITING, { exact: false }).first().waitFor();
      const kept = JSON.parse(await fs.readFile(path.join(profile, 'typed-drafts.json'), 'utf8'));
      assert.deepEqual(kept.flatMap(([, typed]) => (typed.returned ?? []).map(({ text }) => text)), [WAITING]);
      await sleep(5000);
      assert.ok(!(await trace('claude-trace.jsonl')).slice(told).some(({ prompt }) => prompt), 'nothing is sent before the owner has seen to it');
      await page.screenshot({ path: path.join(output, 'waiting-message.png') });
    });
    await stages.run('killed a third time within 10 minutes: it stays closed', async () => {
      await watching();
      const { tree, old } = await kill('third');
      await waitFor(() => !watcherOf(processes()), 'the watcher has ended');
      await sleep(3000);
      assert.deepEqual([await mainPid(old), gone(tree), JSON.parse(await fs.readFile(mark, 'utf8')).run], [null, [], 'stayed']);
      pid = null;
    });
    await stages.run('opened by hand it says so, and a clean quit opens nothing', async () => {
      const app = await electron.launch({ executablePath: require('electron'), cwd: root, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost', root], env, timeout: 60_000 });
      stages.attach(app);
      page = await app.firstWindow();
      await page.locator('.workspace-warning').getByText('Kapelo 短时间内多次意外关闭，所以没有再自动打开。').waitFor();
      await page.screenshot({ path: path.join(output, 'by-hand.png') });
      await watching();
      await waitFor(async () => !await page.getByText('处理中').count(), 'no role that was cut off is shown at work');
      const old = app.process().pid;
      await closeSmokeApplication(app, stages);
      await waitFor(() => !watcherOf(processes()), 'the watcher left with the app');
      await sleep(4000);
      assert.deepEqual([await mainPid(old), JSON.parse(await fs.readFile(mark, 'utf8')).run], [null, undefined]);
    });
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(evidenceOf, null, 2));
    return evidenceOf;
  } catch (error) {
    await page?.screenshot({ path: path.join(output, 'failure.png'), timeout: 3000 }).catch(() => {});
    throw error;
  } finally {
    // Without its mark the watcher opens nothing any more.
    await fs.rm(mark, { force: true }).catch(() => {});
    const left = pid && await mainPid(null).catch(() => null);
    if (left) try { process.kill(left, 'SIGKILL'); } catch { /* It has ended. */ }
  }
}

const runtime = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'agx exit 重开-'));
try {
  const output = await testRun('abnormal-exit', { root });
  stages.output(output);
  await withGuiLock('abnormal-exit', async () => {
    console.log(JSON.stringify(await smoke(runtime, output), null, 2));
  });
  console.log('PASS: abnormal exit smoke. Evidence: ' + output);
} catch (error) {
  console.error(error);
  stages.force();
  process.exitCode = 1;
} finally {
  stages.dispose();
  await fs.rm(runtime, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(error => console.error('Left behind:', error.message));
}
