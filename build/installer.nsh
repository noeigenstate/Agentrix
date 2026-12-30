; What Setup does beyond electron-builder's templates (node_modules/app-builder-lib/templates/nsis).
; - An unattended update of a copy installed for all users installs for the current user instead. The all-users copy, its
;   registry keys and its shortcuts stay as they are, so its key is found again, and passed over again, by every later update.
; - The `agentrix` command: the bin folder of the copy in use is on the user's own PATH, so `agentrix` in any new terminal
;   opens that folder as a project.
; Folders reach PowerShell as environment variables, never as program text: an apostrophe in one cannot break the command.

!include "getProcessInfo.nsh" ; the templates leave it and $pid out once customCheckAppRunning is defined
Var pid

!define AGENTRIX_POWERSHELL `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command`
!define /ifndef AGENTRIX_ENVIRONMENT_KEY "Environment"

!macro agentrixSetEnv NAME VALUE
  Push `${VALUE}`
  System::Call 'kernel32::SetEnvironmentVariable(t "${NAME}", t s)'
!macroend

; Puts the bin folder of the copy in ADD on the user's PATH unless it is there, and takes those of the copies in DROP
; (separated by |) off it. Every other entry keeps its text, %VARIABLES% included. No register changes.
!macro agentrixPath ADD DROP
  !insertmacro agentrixSetEnv SETUP_ADD "${ADD}"
  !insertmacro agentrixSetEnv SETUP_DROP "${DROP}"
  Push $0
  nsExec::Exec `${AGENTRIX_POWERSHELL} "$$ErrorActionPreference = 'Stop'; $$bin = '\resources\integration\bin'; \
    $$plain = { [Environment]::ExpandEnvironmentVariables($$args[0]).TrimEnd('\') }; \
    $$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${AGENTRIX_ENVIRONMENT_KEY}'); \
    $$old = [string]$$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); \
    $$kind = if ($$key.GetValueNames() -contains 'Path') { $$key.GetValueKind('Path') } else { 'ExpandString' }; \
    $$add = if ($$env:SETUP_ADD) { $$env:SETUP_ADD.TrimEnd('\') + $$bin }; \
    $$drop = @($$env:SETUP_DROP -split '\|' | Where-Object { $$_ } | ForEach-Object { $$_.TrimEnd('\') + $$bin } | Where-Object { $$_ -ne $$add }); \
    $$parts = @($$old -split ';' | Where-Object { $$_ -and $$drop -notcontains (& $$plain $$_) }); \
    if ($$add -and @($$parts | ForEach-Object { & $$plain $$_ }) -notcontains $$add) { $$parts += $$add }; \
    $$new = $$parts -join ';'; if ($$new -cne $$old) { $$key.SetValue('Path', $$new, $$kind); exit 10 }"`
  Pop $0
  ${if} $0 == 10
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=1000
  ${endif}
  Pop $0
!macroend

; Waits until no program of FOLDER runs, SECONDS at most, then with END = 1 ends those left. $R0: 0 none runs, 1 some still do.
; The backslash after the folder keeps `...\Agentrix` apart from `...\agentrix-updater\`, where the update itself runs.
!macro agentrixProcesses FOLDER SECONDS END
  !insertmacro agentrixSetEnv SETUP_FOLDER "${FOLDER}"
  System::Call 'kernel32::GetCurrentProcessId() i .R0'
  nsExec::Exec `${AGENTRIX_POWERSHELL} "$$folder = $$env:SETUP_FOLDER.TrimEnd('\') + '\'; \
    function Running { Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $R0 -and $$_.ExecutablePath -and \
      $$_.ExecutablePath.StartsWith($$folder, 'OrdinalIgnoreCase') } }; \
    function Wait($$seconds) { $$until = (Get-Date).AddSeconds($$seconds); \
      while (($$left = @(Running)).Count -and (Get-Date) -lt $$until) { Start-Sleep -Milliseconds 300 }; $$left }; \
    $$left = @(Wait ${SECONDS}); \
    if ($$left.Count -and ${END}) { $$left | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; $$left = @(Wait 5) }; \
    exit [int]($$left.Count -gt 0)"`
  Pop $R0
!macroend

!macro customInit
  ${if} ${Silent}
  ${andIf} ${isUpdated}
  ${andIfNot} ${isForAllUsers}
  ${andIf} $perMachineInstallationFolder != ""
    ; "1" would make the install section ask Windows for an administrator's approval, which nobody is there to give.
    StrCpy $hasPerMachineInstallation "0"
    !insertmacro setInstallModePerUser
    GetFullPathName /SHORT $R0 "$perMachineInstallationFolder\."
    GetFullPathName /SHORT $R1 "$INSTDIR\."
    ${if} $R0 != ""
    ${andIf} $R0 == $R1
      SetErrorLevel 3
      Quit
    ${endif}
    ClearErrors
  ${endif}
!macroend

; An update makes no desktop link where the user has none, on their own desktop or the common one: the templates only know
; that from the registry of the copy they replace, and a move replaces none. They write the link to a folder that goes with Setup.
!macro agentrixDesktopLink
  ${if} ${isUpdated}
  ${andIfNot} ${FileExists} "$oldDesktopLink"
    StrCpy $R0 0
    !insertmacro agentrixFindDesktopLink all
    !insertmacro agentrixFindDesktopLink current
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
    ${if} $R0 == 0
      StrCpy $newDesktopLink "$PLUGINSDIR\${SHORTCUT_NAME}.lnk"
    ${endif}
  ${endif}
!macroend

!macro agentrixFindDesktopLink CONTEXT
  SetShellVarContext ${CONTEXT}
  ${if} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${orIf} ${FileExists} "$DESKTOP\${PRODUCT_FILENAME}.lnk"
    StrCpy $R0 1
  ${endif}
!macroend

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    !insertmacro agentrixDesktopLink
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  ${if} $IsPowerShellAvailable != 0
    !insertmacro _CHECK_APP_RUNNING ; goes by the program's name then
  ${else}
    !insertmacro agentrixEndRunning
  ${endif}
!macroend

!macro agentrixEndRunning
  ${if} ${isUpdated}
    !insertmacro agentrixProcesses "$INSTDIR" 5 1
  ${else}
    !insertmacro agentrixProcesses "$INSTDIR" 0 0
    ${if} $R0 == 1
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK agentrixEnd
      Quit
      agentrixEnd:
      DetailPrint "$(appClosing)"
      !insertmacro agentrixProcesses "$INSTDIR" 0 1
    ${endif}
  ${endif}
  ${while} $R0 == 1
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY agentrixRetry
    SetErrorLevel 2
    Quit
    agentrixRetry:
    !insertmacro agentrixProcesses "$INSTDIR" 0 1
  ${endwhile}
!macroend

; Runs right after the old copy's uninstaller. Those up to 1.7.5-beta.6 take the PATH entry off during an update too, so it
; goes back at once, whether that uninstaller failed or the update breaks off later.
!macro agentrixUninstallCheck FOLDER
  ${if} ${Errors}
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    StrCpy $R0 0
  ${endif}
  ${if} "${FOLDER}" != ""
    !insertmacro agentrixPath "${FOLDER}" ""
  ${endif}
  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

!macro customUnInstallCheck
  ${if} $installMode == "all"
    StrCpy $R1 $perMachineInstallationFolder
  ${else}
    StrCpy $R1 $perUserInstallationFolder
  ${endif}
  !insertmacro agentrixUninstallCheck "$R1"
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro agentrixUninstallCheck "$perUserInstallationFolder"
!macroend

!macro customInstall
  !insertmacro agentrixPath "$INSTDIR" "$perMachineInstallationFolder|$perUserInstallationFolder"
  ; The program itself: a shortcut may still lead to the all-users copy.
  StrCpy $launchLink "$appExe"
  ; Versions up to 1.7.5-beta.6 start Setup and only then quit. The new copy would find the old one open and close again.
  ${if} ${Silent}
  ${andIf} ${isForceRun}
  ${andIf} $installMode != "all"
  ${andIf} $perMachineInstallationFolder != ""
    !insertmacro agentrixProcesses "$perMachineInstallationFolder" 60 0
  ${endif}
!macroend

!macro customUnInstall
  ; During an update the new copy's Setup sees to the PATH.
  ${ifNot} ${isUpdated}
    !insertmacro agentrixPath "" "$INSTDIR"
  ${endif}
!macroend
