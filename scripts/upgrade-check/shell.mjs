// How the parts of upgrade-check.mjs run a program and ask PowerShell.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

export const exec = promisify(execFile);
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');

export async function powershell(script, variables = {}) {
  const { stdout } = await exec(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`],
  { env: { ...process.env, ...variables }, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}
