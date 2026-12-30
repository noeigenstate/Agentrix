// What only the check of an installation for all users needs: an installer without administrator rights, and a look at what must stay.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, powershell } from './shell.mjs';

const COMPILER = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
const SOURCE = fileURLToPath(new URL('../../tests/fixtures/upgrade-restricted.cs', import.meta.url));
const APP_GUID = '4c36fd9b-6339-55d3-a15f-1fe727e80e08';
const HELPER_LIMIT = 60_000;

export async function buildHelper(directory) {
  const helper = path.join(directory, 'restricted.exe');
  await exec(COMPILER, ['/nologo', '/target:exe', `/out:${helper}`, SOURCE], { windowsHide: true, timeout: HELPER_LIMIT });
  return helper;
}

const ask = (helper, ...args) => exec(helper, args, { windowsHide: true, timeout: HELPER_LIMIT }).then(({ stdout }) => JSON.parse(stdout));
export const rightsOf = (helper, pid) => ask(helper, 'rights', String(pid));
export const windowsOf = helper => ask(helper, 'windows');
export const takeScreenshot = (helper, file) => ask(helper, 'screenshot', file);

// As Node writes a command line: an NSIS installer does not know a quoted "/S". No part holds a quote.
export const commandLine = parts => parts.map(part => /\s/.test(part) ? `"${part}"` : part).join(' ');

// Runs a program without administrator rights until it ends; gives the rights it had and what it printed.
export async function runRestricted(helper, command, options = { timeout: HELPER_LIMIT }) {
  const file = path.join(path.dirname(helper), 'rights.json');
  const { stdout } = await exec(helper, ['run', file, commandLine(command)], { windowsHide: true, ...options });
  return { rights: JSON.parse(fs.readFileSync(file, 'utf8')), output: stdout };
}

// The Windows error of a request for administrator rights, 0 when it was granted. On a user's computer this opens a dialog.
export const askElevation = helper => ask(helper, 'elevate');
export const askElevationRestricted = async helper => {
  const { rights, output } = await runRestricted(helper, [helper, 'elevate']);
  return { rights, refused: JSON.parse(output) };
};

// The service that answers every such request. Without it the request fails at once, where the runner would approve it.
export const stopElevation = () => powershell(`
  Set-Service -Name Appinfo -StartupType Disabled; Stop-Service -Name Appinfo -Force
  if ((Get-Service -Name Appinfo).Status -ne 'Stopped') { throw 'The Appinfo service still runs.' }
  'true'`);

// Manual is what Windows sets: a request starts it.
export const restoreElevation = () => powershell(`
  Set-Service -Name Appinfo -StartupType Manual; Start-Service -Name Appinfo
  'true'`);

const stamp = file => { const { size, mtimeMs } = fs.statSync(file); return `${size} bytes, ${mtimeMs}`; };

// Every file of the all-users copy, its links and its HKLM values, each with what would show a change.
export async function readMachine(folder, links, guid = APP_GUID) {
  const values = await powershell(`
    $values = @{}
    foreach ($software in 'HKLM:\\Software', 'HKLM:\\Software\\WOW6432Node') {
      foreach ($key in "$software\\$env:UPGRADE_CHECK_GUID", "$software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\$env:UPGRADE_CHECK_GUID") {
        if (-not (Test-Path -LiteralPath $key)) { continue }
        $item = Get-Item -LiteralPath $key
        foreach ($name in $item.GetValueNames()) { $values["$key\\$name"] = [string]$item.GetValue($name) }
      }
    }
    $values | ConvertTo-Json -Compress`, { UPGRADE_CHECK_GUID: guid });
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
    .map(item => path.join(item.parentPath, item.name));
  const shared = links.filter(link => link.shared).map(link => link.file);
  return { ...values, ...Object.fromEntries([...files, ...shared].map(file => [file, stamp(file)])) };
}

// The file that `agentrix` starts in a terminal opened now: Windows puts the user's PATH behind the computer's.
export const terminalCommand = () => powershell(`
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  $found = Get-Command agentrix.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  @{ file = [string]$found.Path } | ConvertTo-Json -Compress`).then(({ file }) => file);
