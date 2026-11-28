---
name: dev-copy-launch
description: Use when starting or restarting the local development copy of Agentrix from an agent's shell (to show the owner a change, or to look at one yourself). Covers the isolated profile, the environment that must be cleared first, and how to close the copy without touching the owner's real app.
---

# Launch the development copy

The development copy is this folder run unpackaged with its own data folder. The installed app keeps running beside it and must not be closed, restarted or typed into.

## Clear the environment first
An agent's shell carries variables of the agent's own session. A copy started from it hands them to every CLI it opens.

- `CLAUDE_CODE_CHILD_SESSION` (with `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_PID`, `CLAUDE_ENV_FILE`, `CLAUDE_EFFORT`): Claude Code inside the copy shows "Transcript saving is off" and writes no transcript. The reading view then never confirms a sent message: it stays "delivery not confirmed" and the list shows it as queued, although the terminal answered.
- `AGENTRIX_*` and `ELECTRON_RUN_AS_NODE`: the copy would take the installed app's bootstrap, seats and shims.

Remove all of them, then set only `AGENTRIX_DATA_DIR`.

## Start (PowerShell)
```powershell
$base = Join-Path $env:LOCALAPPDATA 'Temp\agentrix-dev'      # any folder outside the project
Get-ChildItem Env: | Where-Object {
  $_.Name -like 'AGENTRIX_*' -or $_.Name -eq 'ELECTRON_RUN_AS_NODE' -or
  $_.Name -match '^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_EFFORT$|CLAUDE_PID$|CLAUDE_ENV_FILE$)'
} | ForEach-Object { Remove-Item "Env:$($_.Name)" }
$env:AGENTRIX_DATA_DIR = Join-Path $base 'profile'
Start-Process -FilePath node -ArgumentList 'scripts/start.mjs' -WorkingDirectory '<project>' `
  -WindowStyle Minimized -RedirectStandardOutput (Join-Path $base 'dev.log') `
  -RedirectStandardError (Join-Path $base 'dev.err.log')
```
- `scripts/start.mjs` builds the page into `dist/` and then starts Electron, about 20 to 40 seconds. No role may be building or reading `dist/` at that moment.
- `-WindowStyle Hidden` makes the app window invisible. Use `Minimized`.
- The copy is up when an `electron.exe` whose command line holds the project path and no `--type=` exists and answers `Responding`.

## Account quota in the copy
With `AGENTRIX_DATA_DIR` set, the copy does not read account quota (`electron/features/agents/usage-host.cjs`), so the usage pane shows no Antigravity block and only what a running session reports itself. Add `$env:AGENTRIX_TEST_AGENTS = '1'` before the start to read quota as the installed app does. It reads the real accounts, so set it only when the owner wants to see those figures.

## Close before a relaunch
Find that same `electron.exe` and call `CloseMainWindow()` on it, then wait until it is gone. Exit can take longer than 30 seconds: the copy finishes its sessions and backs up the memory database first. Wait and look again; do not kill it. Never end `Agentrix.exe` under Program Files: that is the owner's real app, and the lead's own session runs inside it.

## What a restart is needed for
Changes under `electron/` and `integration/` load only at start. Page changes under `src/` also need the build that the start performs.

## Where records go
A project opened in the copy gets its own collaboration memory database: `<git common dir>/agentrix/memory.db`, or `<project>/.agentrix/memory.db` when the folder is not a Git repository. It appears with the first message sent in that project.
