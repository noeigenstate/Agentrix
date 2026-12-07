; The `agentrix` command: the installer puts its folder on the user's PATH and the uninstaller takes it off again,
; so `agentrix` in any new terminal opens that folder as a project. Only the user's own PATH is changed.
!macro agentrixPath ACTION
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$dir = '$INSTDIR\resources\integration\bin'; $$old = [Environment]::GetEnvironmentVariable('Path', 'User'); $$parts = @(($$old -split ';') | Where-Object { $$_ -and $$_.TrimEnd('\') -ne $$dir }); if ('${ACTION}' -eq 'add') { $$parts += $$dir }; [Environment]::SetEnvironmentVariable('Path', ($$parts -join ';'), 'User')"`
!macroend

!macro customInstall
  !insertmacro agentrixPath add
!macroend

!macro customUnInstall
  !insertmacro agentrixPath remove
!macroend
