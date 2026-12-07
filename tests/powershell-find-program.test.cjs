const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFile } = require('node:child_process'), { promisify } = require('node:util');
const { isolatedEnvironment } = require('../scripts/native-approval-probe.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const exec = promisify(execFile), integration = path.resolve(__dirname, '../integration');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-find-program-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return root;
}
const powershell = () => path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');

test('the PowerShell bootstrap finds an agent on PATH in PowerShell\'s order and never through Get-Command',
  { skip: process.platform !== 'win32', timeout: 15000 * timeoutScale }, async t => {
    const source = fs.readFileSync(path.join(integration, 'bootstrap.ps1'), 'utf8');
    // For a name that is not installed, Get-Command goes on to analyse every installed module before it answers.
    assert.doesNotMatch(source.split(/\r?\n/).filter(line => !line.trim().startsWith('#')).join('\n'), /Get-Command/);
    const root = fixture(t), first = path.join(root, 'first'), second = path.join(root, 'second folder'), script = path.join(root, 'finder.ps1');
    for (const [folder, names] of [[first, ['script.ps1', 'script.cmd', 'script', 'batch.cmd', 'batch', 'bare']], [second, ['batch.bat', 'late.exe']]]) {
      fs.mkdirSync(folder); for (const name of names) fs.writeFileSync(path.join(folder, name), '');
    }
    const begin = source.indexOf('function global:Find-AgentrixProgram');
    fs.writeFileSync(script, '\ufeff' + source.slice(begin, source.indexOf('function global:Send-AgentrixEvent', begin)) + `
$env:PATHEXT = '.COM;.EXE;.BAT;.CMD'
$env:Path = ';"' + $env:FINDER_FIRST + '";' + $env:FINDER_SECOND + '\\;'
Write-Output (@('script', 'batch', 'bare', 'late', 'absent') | ForEach-Object { "$(Find-AgentrixProgram $_)" } | ConvertTo-Json -Compress)
`);
    const result = await exec(powershell(), ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      { env: { ...isolatedEnvironment(root), FINDER_FIRST: first, FINDER_SECOND: second }, windowsHide: true, timeout: 8000 * timeoutScale });
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout).map(found => found.toLowerCase()),
      [path.join(first, 'script.ps1'), path.join(first, 'batch.cmd'), path.join(first, 'bare'), path.join(second, 'late.exe'), ''].map(found => found.toLowerCase()),
      'a script before PATHEXT before the bare name, an earlier folder before a later one, quoted and empty entries read');
  });
