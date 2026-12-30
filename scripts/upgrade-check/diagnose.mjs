// What upgrade-check.mjs prints when a wait of it fails: the processes, the windows and a screenshot of that moment.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitFor } from '../wait.mjs';
import { buildHelper, rightsOf, takeScreenshot, windowsOf } from './all-users.mjs';
import { powershell } from './shell.mjs';

// build-windows.yml uploads this folder when the check fails.
const REPORT = path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'upgrade-check-report');

// Everything from the all-users folder and the user's, the installers, and Explorer, which starts the app for an installer.
export const readRelated = () => powershell(`
  $roots = $env:ProgramFiles, "$env:LOCALAPPDATA\\Programs" | ForEach-Object { "$_\\agentrix\\" }
  $all = @(Get-CimInstance Win32_Process); $names = @{}
  foreach ($process in $all) { $names[[int]$process.ProcessId] = $process.Name }
  $found = @($all | Where-Object { $process = $_
    $process.Name -eq 'explorer.exe' -or $process.Name -like 'Agentrix-Setup*' -or
      ($process.ExecutablePath -and ($roots | Where-Object { $process.ExecutablePath.StartsWith($_, 'OrdinalIgnoreCase') })) } | ForEach-Object {
    @{ pid = $_.ProcessId; parent = $_.ParentProcessId; parentName = [string]$names[[int]$_.ParentProcessId]; name = $_.Name
      path = [string]$_.ExecutablePath; command = [string]$_.CommandLine; session = $_.SessionId } })
  @{ found = $found } | ConvertTo-Json -Depth 4 -Compress`).then(({ found }) => found);

export const processLine = ({ pid, parent, parentName, name, path: file, command, session, rights }) =>
  `process ${pid} ${name} | parent ${parent} ${parentName || '(ended)'} | session ${session} | rights ${rights} | ${command || file || 'path not readable'}`;
export const windowLine = ({ pid, title, kind }) => `window of ${pid} | ${kind} | ${JSON.stringify(title)}`;

const reason = error => String(error.stderr || error.message).trim();
let helper;

// Prints instead of failing: the failure that led here is the one that counts.
async function report(label) {
  const attempt = async (what, work) => { try { await work(); } catch (error) { console.log(`${what} not available: ${reason(error)}`); } };
  console.log(`--- What runs and shows: ${label}`);
  await attempt('Screenshot and windows', async () => {
    helper ??= await buildHelper(fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-check-')));
    fs.mkdirSync(REPORT, { recursive: true });
    const file = path.join(REPORT, `${Date.now()}-${label.replace(/[^a-z0-9]+/gi, '-')}.png`);
    await attempt('Screenshot', async () => { await takeScreenshot(helper, file); console.log(`screenshot ${file}`); });
    for (const item of await windowsOf(helper)) console.log(windowLine(item));
  });
  await attempt('Processes', async () => {
    const rights = pid => helper ? rightsOf(helper, pid).then(JSON.stringify, error => `unknown (${reason(error)})`) : 'unknown';
    const lines = await Promise.all((await readRelated()).map(async item => processLine({ ...item, rights: await rights(item.pid) })));
    console.log(lines.join('\n') || 'no process of either folder');
  });
  console.log('---');
}

// Does the work. When that fails, shows what the computer looked like, then passes the failure on.
export async function reported(label, work) {
  try { return await work(); } catch (error) { await report(label); throw error; }
}
export const wait = (check, label, limit) => reported(label, () => waitFor(check, label, limit));
