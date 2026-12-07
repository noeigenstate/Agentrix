@echo off
rem Command Prompt terminals: UTF-8 text, the refreshed PATH and a prompt that tells Agentrix where it is. The prompt
rem prints an invisible OSC marker, ESC ] 6973;Agentrix;prompt;<directory> ESC \ , before the usual "C:\path>".
chcp 65001 >nul
set "AGENTRIX_BOOTSTRAP="
for /f "usebackq delims=" %%P in (`powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0print-path.ps1"`) do set "PATH=%%P"
echo   AGENTRIX
echo.
prompt $E]6973;Agentrix;prompt;$P$E\$P$G
