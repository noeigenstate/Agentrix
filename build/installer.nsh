; What Setup does beyond electron-builder's templates (node_modules/app-builder-lib/templates/nsis).
; - An unattended update of a copy installed for all users installs for the current user instead. The all-users copy, its
;   registry keys and its shortcuts stay as they are, so its key is found again, and passed over again, by every later update.
; - The `agentrix` command: the bin folder of the copy in use is on the user's own PATH, so `agentrix` in any new terminal
;   opens that folder as a project.
; Folders reach PowerShell as environment variables, never as program text: an apostrophe in one cannot break the command.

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

; The path Windows itself has for PATH, in RESULT: no 8.3 names, links or SUBST drives, so two ways to write one folder compare
; equal. RESULT stays as it is when Windows does not tell; $0 is -1 when it does not open PATH, with its error in $1. Uses $0 to $2.
!macro agentrixRealPath PATH RESULT
  Push `${PATH}`
  System::Call 'kernel32::CreateFileW(w s, i 0, i 7, p 0, i 3, i 0x02000000, p 0) p .r0 ?e' ; FILE_FLAG_BACKUP_SEMANTICS: folders too
  Pop $1
  ${if} $0 != -1
    System::Call 'kernel32::GetFinalPathNameByHandleW(p r0, w .r1, i ${NSIS_MAX_STRLEN}, i 2) i .r2' ; VOLUME_NAME_NT
    System::Call 'kernel32::CloseHandle(p r0)'
    ${if} $2 > 0
    ${andIf} $2 < ${NSIS_MAX_STRLEN}
      StrCpy ${RESULT} $1
    ${endif}
  ${endif}
!macroend

; The path of the program with the id $R7 in $R9, "" when it has ended or is a part of Windows without one. $3 is the opened
; program, 0 when Windows refuses that, as for one of another user; it tells the path even so. Uses $0 to $2.
!macro agentrixProgramPath
  System::Call 'kernel32::QueryFullProcessImageNameW(p r3, i 1, w .R9, *i ${NSIS_MAX_STRLEN})' ; PROCESS_NAME_NATIVE
  ${if} $R9 == ""
    System::Alloc 65536
    Pop $1
    System::Call '*(p R7, &i2 0, &i2 65534, p r1) p .r0'
    System::Call 'ntdll::NtQuerySystemInformation(i 88, p r0, i 12, p 0)' ; SystemProcessIdInformation
    System::Call '*$1(&w${NSIS_MAX_STRLEN} .R9)'
    System::Free $0
    System::Free $1
  ${endif}
  ${if} $R9 != ""
    !insertmacro agentrixRealPath "\\?\GLOBALROOT$R9" $R9
  ${endif}
!macroend

; Waits until no program of FOLDER runs, SECONDS at most, then with END = 1 ends those left. $R0: 0 none runs, 1 some still do
; or Windows does not say. Uses $0 to $3 and $R0 to $R9. It asks Windows itself: PowerShell can be blocked, hang or be broken by
; its environment, and a program's name says nothing about its folder.
; Only a full path below the root of a drive or share is compared. No program counts for any other FOLDER: it would mean the
; current folder or drive, or every program of a drive.
; The backslash after the folder keeps `...\Agentrix` apart from `...\agentrix-updater\`, where the update itself runs.
!macro agentrixProcesses FOLDER SECONDS END
  StrCpy $R0 0
  StrCpy $R1 ""
  StrCpy $1 "" ; what FOLDER has after the root
  Push `${FOLDER}`
  System::Call 'ntdll::RtlDetermineDosPathNameType_U(w s) i .r0'
  ${if} $0 == 1 ; \\server\share\...
  ${orIf} $0 == 2 ; C:\...
    Push `${FOLDER}`
    System::Call 'kernel32::GetFullPathNameW(w s, i ${NSIS_MAX_STRLEN}, w .r1, p 0)' ; no . and .. left
    System::Call 'shlwapi::PathSkipRootW(w r1) w .r1'
  ${endif}
  ${if} $1 != ""
    !insertmacro agentrixRealPath "${FOLDER}" $R1
    StrCpy $R2 $R1 1 -1
    ${if} $R2 == "\" ; a link to the root of a drive
      StrCpy $R1 ""
    ${elseif} $R1 != ""
      StrCpy $R1 "$R1\"
    ${elseif} $0 != -1
    ${orIf} $1 > 3 ; 2 and 3: there is no such folder. After any other error programs may run in it.
      StrCpy $R0 1
    ${endif}
  ${endif}
  ${if} $R1 != ""
    StrLen $R2 $R1
    ; SeDebugPrivilege, for an administrator only: the programs of other users can be ended too.
    System::Call 'ntdll::RtlAdjustPrivilege(i 20, i 1, i 0, *i .R3)'
    System::Call 'kernel32::GetCurrentProcessId() i .R8'
    System::Call 'kernel32::GetTickCount() i .R3'
    IntOp $R3 $R3 + ${SECONDS}000 ; waits until then
    StrCpy $R4 0 ; 1: ends what it finds
    System::Alloc 65536
    Pop $R5
    ${do}
      StrCpy $R0 1
      System::Call 'psapi::EnumProcesses(p R5, i 65536, *i .R6) i .R7'
      ${if} $R7 != 0
        StrCpy $R0 0
        ${while} $R6 > 0
          IntOp $R6 $R6 - 4
          IntOp $R7 $R5 + $R6
          System::Call '*$R7(i .R7)'
          ${if} $R7 != $R8
            !insertmacro agentrixEndProgram
          ${endif}
        ${endwhile}
      ${endif}
      ${if} $R0 == 0
        ${break}
      ${endif}
      System::Call 'kernel32::GetTickCount() i .R7'
      IntOp $R9 $R3 - $R7
      ${if} $R9 > 0
        Sleep 250
      ${elseif} $R4 == ${END}
        ${break}
      ${else}
        StrCpy $R4 1
        IntOp $R3 $R7 + 5000
      ${endif}
    ${loop}
    System::Free $R5
  ${endif}
!macroend

; For agentrixProcesses: sets $R0 to 1 if the program with the id $R7 runs from the folder $R1 ($R2 long), and ends it if $R4 is 1.
!macro agentrixEndProgram
  System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i R7) p .r3' ; PROCESS_QUERY_LIMITED_INFORMATION; open, the id stays its own
  !insertmacro agentrixProgramPath
  StrCpy $R9 $R9 $R2
  ${if} $R9 == $R1
    StrCpy $R0 1
    ${if} $R4 == 1
    ${andIf} $3 != 0
      System::Call 'kernel32::OpenProcess(i 1, i 0, i R7) p .r0' ; PROCESS_TERMINATE
      System::Call 'kernel32::TerminateProcess(p r0, i 1)'
      System::Call 'kernel32::CloseHandle(p r0)'
    ${endif}
  ${endif}
  System::Call 'kernel32::CloseHandle(p r3)'
!macroend

!macro customInit
  ; PowerShell 7 hands its module folders on to what a terminal starts. With them the check in the uninstaller of versions up to
  ; 1.7.5-beta.9 takes PowerShell for blocked and ends every program of the app's name, in other folders too.
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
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
  !insertmacro agentrixEndRunning
!macroend

!macro agentrixEndRunning
  ${if} ${isUpdated}
    !insertmacro agentrixProcesses "$INSTDIR" 5 1
  ${else}
    ; The second is for what is just ending: the uninstaller itself, which goes on as a copy outside the folder.
    !insertmacro agentrixProcesses "$INSTDIR" 1 0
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
