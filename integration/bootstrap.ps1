$ErrorActionPreference = 'Continue'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
. (Join-Path $PSScriptRoot 'refresh-path.ps1')
$global:AgentrixSession = Get-Content -LiteralPath $env:AGENTRIX_BOOTSTRAP -Raw -Encoding UTF8 | ConvertFrom-Json
$bootstrapVersion = $global:AgentrixSession.version
if ($global:AgentrixSession.PSObject.Properties['version'] -and
    (($bootstrapVersion -isnot [int] -and $bootstrapVersion -isnot [long] -and $bootstrapVersion -isnot [double]) -or $bootstrapVersion -ne 1 -or
        $global:AgentrixSession.format -cne 'agentrix.bootstrap')) {
    throw 'Unsupported Kapelo bootstrap format or version.'
}
if ($global:AgentrixSession.PSObject.Properties['format'] -and $global:AgentrixSession.format -cne 'agentrix.bootstrap') {
    throw 'Unsupported Kapelo bootstrap format.'
}
# The owner's own shell: every CLI typed here runs as it would in any terminal, with nothing of Agentrix added.
Remove-Item Env:AGENTRIX_BOOTSTRAP, Env:AGENTRIX_DISPATCH_DEPTH, Env:AGENTRIX_RUN_ID, Env:AGENTRIX_RUN_PROOF, Env:AGENTRIX_SHIM_NODE, Env:AGENTRIX_ACCOUNT_BASELINE -ErrorAction SilentlyContinue
$global:AgentrixEventSequence = 0
Set-Location -LiteralPath $global:AgentrixSession.projectPath
# A program is the first file on PATH with its name, in PowerShell's own order within a folder: script, PATHEXT, bare
# name. Get-Command is not asked: for a name that is not installed it goes on to analyse every installed PowerShell
# module, which delays each terminal by seconds where many are installed.
function global:Find-AgentrixProgram {
    param([string]$Name)
    $extensions = if ($env:PATHEXT) { $env:PATHEXT } else { '.COM;.EXE;.BAT;.CMD' }
    $suffixes = @('.ps1') + @($extensions -split ';' | Where-Object { $_ }) + @('')
    foreach ($folder in ($env:Path -split ';')) {
        $folder = $folder.Trim().Trim('"')
        if (-not $folder) { continue }
        if (Test-Path -LiteralPath ($folder.TrimEnd('\') + '\.agentrix-shims')) { continue }
        foreach ($suffix in $suffixes) {
            $candidate = $folder.TrimEnd('\') + '\' + $Name + $suffix
            if ([IO.File]::Exists($candidate)) { return $candidate }
        }
    }
}
function global:Send-AgentrixEvent {
    param([string]$Type)
    $global:AgentrixEventSequence++
    try {
        $eventData = @{
            v = 1
            projectId = $global:AgentrixSession.projectId
            sessionKey = $global:AgentrixSession.sessionKey
            type = $Type
            sequence = $global:AgentrixEventSequence
            codexAvailable = [bool](Find-AgentrixProgram codex)
            codexHome = $(if ($env:CODEX_HOME) { $env:CODEX_HOME } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.codex' } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex' })
            cwd = (Get-Location).ProviderPath
        }
        $eventData = $eventData | ConvertTo-Json -Compress
        $pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $global:AgentrixSession.pipeName, [System.IO.Pipes.PipeDirection]::InOut)
        try {
            $pipe.Connect(750)
            $writer = [System.IO.StreamWriter]::new($pipe, [System.Text.UTF8Encoding]::new($false), 1024, $true)
            try { $writer.WriteLine($eventData); $writer.Flush() } finally { $writer.Dispose() }
        } finally { $pipe.Dispose() }
    } catch { }
}

function global:prompt {
    Send-AgentrixEvent 'shell-prompt'
    $line = 'PS ' + (Get-Location).Path
    # Windows PowerShell's line editor keeps the column typing starts at, and after a new width it writes there. A prompt that
    # wraps ends at another column then, so behind a long folder the typing starts on a line of its own. East Asian letters take two cells.
    $cells = $line.Length + [regex]::Matches($line, '[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]').Count
    $line + $(if ($cells -gt 40) { "`n" }) + '> '
}

# No user profile is modified.
Write-Host '  KAPELO' -ForegroundColor DarkGray
Write-Host ''
Send-AgentrixEvent 'shell-ready'
