// How upgrade-check.mjs reads Windows and runs installers and the installed app.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { waitFor } from '../wait.mjs';
import { appRoots } from './points.mjs';

export const exec = promisify(execFile);
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const INSTALL_LIMIT = 120_000, STATE_LIMIT = 45_000;

// The app and its installers start as on a user's computer: without this repository's or the job's own switches.
const appEnvironment = () => Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(?:AGENTRIX_|ELECTRON_|NODE_OPTIONS$)/i.test(key)));

export async function powershell(script, variables = {}) {
  const { stdout } = await exec(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`],
  { env: { ...process.env, ...variables }, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}

export const readSystem = () => powershell(`
  $keys = 'HKCU:\\Software', 'HKLM:\\Software', 'HKLM:\\Software\\WOW6432Node' | ForEach-Object { $_ + '\\Microsoft\\Windows\\CurrentVersion\\Uninstall' }
  $entries = @($keys | Where-Object { Test-Path -LiteralPath $_ } | Get-ChildItem | Where-Object { $_.GetValue('DisplayName') } | ForEach-Object {
    @{ name = [string]$_.GetValue('DisplayName'); version = [string]$_.GetValue('DisplayVersion'); command = [string]$_.GetValue('UninstallString')
      shared = $_.Name.StartsWith('HKEY_LOCAL_MACHINE') } })
  $shell = New-Object -ComObject WScript.Shell
  $places = @{ Programs = 'start menu'; CommonPrograms = 'start menu'; DesktopDirectory = 'desktop'; CommonDesktopDirectory = 'desktop' }
  $links = @(foreach ($place in $places.Keys) { foreach ($name in 'Agentrix.lnk', 'Kapelo.lnk') {
    $file = Join-Path ([Environment]::GetFolderPath($place)) $name
    if (Test-Path -LiteralPath $file) { @{ place = $places[$place]; name = $name; file = $file
      target = [string]$shell.CreateShortcut($file).TargetPath; shared = $place.StartsWith('Common') } }
  } })
  @{ entries = $entries; links = $links; userPath = [string][Environment]::GetEnvironmentVariable('Path', 'User') } | ConvertTo-Json -Depth 4 -Compress`);

// Every process started from the install folder.
export const readProcesses = folder => powershell(`
  $root = $env:UPGRADE_CHECK_FOLDER + '\\'
  $found = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, 'OrdinalIgnoreCase') } | ForEach-Object {
    $process = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    @{ pid = $_.ProcessId; parent = $_.ParentProcessId; path = $_.ExecutablePath; command = [string]$_.CommandLine
      window = [bool]($process -and $process.MainWindowHandle -ne 0) } })
  @{ found = $found } | ConvertTo-Json -Depth 4 -Compress`, { UPGRADE_CHECK_FOLDER: folder }).then(({ found }) => found);

export const install = (installer, args) => exec(installer, args, { env: appEnvironment(), cwd: os.tmpdir(), timeout: INSTALL_LIMIT });

// The app the installer started again, once its window shows; whatever was last seen when none does, for the point to judge.
export async function relaunched(folder) {
  let processes = [];
  await waitFor(async () => { processes = await readProcesses(folder); return appRoots(processes).some(item => item.window); }, 'the relaunched app shows its window', STATE_LIMIT)
    .catch(error => console.log(error.message));
  return processes;
}

const allEnded = folder => waitFor(async () => !(await readProcesses(folder)).length, 'the app ends after it was asked to quit', STATE_LIMIT);

// Closes the window as its owner would; the seeded settings make that quit the app instead of keeping it in the tray.
export async function closeApp(folder, processes) {
  for (const { pid } of appRoots(processes).filter(item => item.window)) {
    await powershell('[bool](Get-Process -Id $env:UPGRADE_CHECK_PID).CloseMainWindow() | ConvertTo-Json', { UPGRADE_CHECK_PID: String(pid) });
  }
  await allEnded(folder);
}

// Opens the installed app, gives it to `use`, and quits it the normal way.
export async function withApp(folder, use) {
  const { _electron } = await import('playwright-core');
  const app = await _electron.launch({ executablePath: path.join(folder, 'Agentrix.exe'), cwd: os.tmpdir(), env: appEnvironment(), timeout: STATE_LIMIT });
  const page = await app.firstWindow({ timeout: STATE_LIMIT });
  await page.waitForFunction(() => !!window.agentrix, null, { timeout: STATE_LIMIT });
  const result = await use(app, page);
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await allEnded(folder);
  return result;
}

// The computer had no Agentrix before the check, so whatever runs from its folder was started by the check.
export async function endLeftovers(folder) {
  for (const { pid } of await readProcesses(folder)) {
    try { process.kill(pid); } catch { /* It ended with its parent. */ }
  }
}

// `agentrix <folder>` while the app runs: a second launch hands the folder over and ends.
export const openFolder = (folder, project) => exec(path.join(folder, 'Agentrix.exe'), [project],
  { env: appEnvironment(), cwd: os.tmpdir(), timeout: STATE_LIMIT });
