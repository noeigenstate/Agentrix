import { openPlainTerminal } from './plain-terminal.mjs';
import { testRun } from './test-output.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { _electron as electron } from 'playwright-core';
import { waitFor } from './wait.mjs';

const require = createRequire(import.meta.url), exec = promisify(execFile), root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = await testRun('path-refresh'), profile = path.join(output, 'profile'), bin = path.join(output, 'inherited-bin'), home = path.join(output, 'codex-home');
const project = { id: randomUUID(), name: '环境刷新', path: path.join(output, 'project'), restore: { terminal: false, codex: false } };
for (const folder of [profile, bin, home, project.path]) await fs.mkdir(folder, { recursive: true });
await fs.writeFile(path.join(bin, 'agentrix-extra.cmd'), '@echo off\r\necho EXTRA_PATH_OK\r\n');
await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, projects: [project], settings: { language: 'zh', restoreSessions: false, closeToTray: false, notifications: false } }));
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), powershell = path.join(system32, 'WindowsPowerShell/v1.0/powershell.exe');
const env = { ...process.env, AGENTRIX_DATA_DIR: profile, CODEX_HOME: home, PG_PATH_SENTINEL: 'keep-me' };
const inherited = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] || '';
const normalize = value => value.trim().replace(/^"|"$/g, '').replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
const omitted = [system32, path.join(process.env.SystemRoot || 'C:\\Windows', 'SysWOW64')].map(normalize);
env.Path = bin + ';' + inherited.split(';').filter(value => !omitted.includes(normalize(value))).join(';');
delete env.ELECTRON_RUN_AS_NODE; delete env.AGENTRIX_DEV_URL;
// Model an app started before the installer added a directory. Reading actual
// stored Windows PATH needs no registry edits and works on CI without MiMo.
const before = await exec(powershell, ['-NoLogo', '-NoProfile', '-Command', '[bool](Get-Command where.exe -CommandType Application -ErrorAction SilentlyContinue)'], { env, windowsHide: true, timeout: 10000 });
assert.equal(before.stdout.trim(), 'False', 'stale parent environment cannot find the probe');
const packaged = process.argv.includes('--packaged'), errors = [], proofs = [];
const executableIndex = process.argv.indexOf('--executable');
const executable = executableIndex >= 0 ? path.resolve(process.argv[executableIndex + 1]) : null;
let app, page;
const state = async () => (await page.evaluate(() => window.agentrix.getState())).value.projects[0];
const write = (id, data) => page.evaluate(({ id, data }) => window.agentrix.writeTerminal(id, data), { id, data });
async function prove(id, label) {
  const name = `${label}.json`;
  await write(id, `[IO.File]::WriteAllText((Join-Path (Get-Location).Path '${name}'), (@{pid=$PID;command=(Get-Command where.exe -CommandType Application | Select-Object -First 1).Source;run=(@(& where.exe where.exe));extra=(Get-Command agentrix-extra.cmd).Source;kept=$env:PG_PATH_SENTINEL;mimo=(Get-Command mimo.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source} | ConvertTo-Json -Compress))\r`);
  const file = path.join(project.path, name);
  await waitFor(async () => fs.readFile(file, 'utf8').then(text => { try { return !!JSON.parse(text).command; } catch { return false; } }, () => false), label);
  await waitFor(async () => (await state()).terminals.find(terminal => terminal.id === id).shellReady, 'probe returns to prompt');
  const value = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(normalize(value.command), normalize(path.join(system32, 'where.exe')));
  assert.ok(value.run.some(location => normalize(location) === normalize(value.command)), 'the newly resolved native command executes');
  assert.equal(normalize(value.extra), normalize(path.join(bin, 'agentrix-extra.cmd')));
  assert.equal(value.kept, 'keep-me');
  proofs.push({ label, ...value }); return value;
}
try {
  app = await electron.launch({ executablePath: executable || (packaged ? path.join(root, 'release/win-unpacked/Agentrix.exe') : require('electron')), args: executable || packaged ? [] : [root], cwd: root, env });
  const appPid = app.process().pid;
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message));
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.waitForSelector('.project-panel');
  const panel = page.locator(`[data-project-id="${project.id}"]`);
  await openPlainTerminal(page, project.id);
  await waitFor(async () => (await state()).shellReady, 'initial terminal');
  const first = await prove(project.id, 'initial');
  await panel.getByRole('button', { name: `${project.name} 的更多操作`, exact: true }).click(); await panel.getByRole('menuitem', { name: '新建终端并分屏', exact: true }).click();
  await waitFor(async () => (await state()).terminals.length === 2 && (await state()).terminals.every(terminal => terminal.shellReady), 'new split');
  const neighbor = (await state()).terminals[1]; const split = await prove(neighbor.id, 'split');
  const primary = page.locator(`[data-terminal-id="${project.id}"]`);
  const started = (await state()).terminals.map(terminal => terminal.sessionId);
  await panel.getByRole('button', { name: `${project.name} 的更多操作`, exact: true }).click();
  await page.getByRole('menuitem', { name: '重启当前项目', exact: true }).click();
  await waitFor(async () => (await state()).terminals.every((terminal, index) => terminal.sessionId !== started[index] && terminal.shellReady), 'menu restarts every terminal of the project');
  const restarted = await prove(project.id, 'restarted'); assert.notEqual(restarted.pid, first.pid);
  assert.notEqual((await prove(neighbor.id, 'split-restarted')).pid, split.pid);
  const neighborSession = (await state()).terminals[1].sessionId;
  await write(neighbor.id, "Write-Output 'NEIGHBOR_DRAFT_STAYS'");
  const splitSession = (await state()).terminals[0].sessionId;
  // A split's tools take the pointer only while it is at the split's top edge or the keyboard is on them, so move there first.
  await primary.hover({ position: { x: 30, y: 20 } });
  await primary.getByRole('button', { name: `重启 ${project.name} 终端 1`, exact: true }).click();
  await waitFor(async () => { const terminal = (await state()).terminals[0]; return terminal.sessionId !== splitSession && terminal.shellReady; }, 'split header restarts the terminal');
  await prove(project.id, 'split-header-restarted');
  await write(project.id, 'exit\r');
  await waitFor(async () => (await state()).terminals[0].status === 'exited', 'shell exits');
  await primary.getByRole('button', { name: '重新启动', exact: true }).click();
  await waitFor(async () => (await state()).terminals[0].shellReady, 'reopened terminal');
  await prove(project.id, 'reopened');
  assert.equal((await state()).terminals[1].sessionId, neighborSession, 'neighbor session survives a one-terminal restart');
  assert.ok((await page.evaluate(id => window.agentrix.attachTerminal(id), neighbor.id)).value.data.includes('NEIGHBOR_DRAFT_STAYS'));
  assert.equal(app.process().pid, appPid, 'Agentrix has not restarted');
  const parentUnchanged = await app.evaluate((_electron, original) => process.env.Path === original, env.Path);
  assert.ok(parentUnchanged, 'parent PATH stays unchanged');
  assert.deepEqual(errors, []);
  await page.screenshot({ path: path.join(output, 'refreshed-terminals.png') });
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ packaged, executable, appPid, parentUnchanged, proofs, errors }, null, 2));
  console.log(`PASS: unchanged app process opens/restarts local terminals and the whole project with fresh Windows PATH, preserves injected tools and neighbor drafts. Evidence: ${output}`);
} catch (error) { console.error(error); if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {}); throw error; }
finally {
  if (app) {
    try {
      if (page && !page.isClosed()) {
        for (const terminal of (await state()).terminals) if (terminal.sessionId && terminal.status !== 'exited') await write(terminal.id, '\x03exit\r');
        await waitFor(async () => (await state()).terminals.every(terminal => !terminal.sessionId || terminal.status === 'exited'), 'isolated shells exit');
      }
    } finally { await app.close(); }
  }
}
