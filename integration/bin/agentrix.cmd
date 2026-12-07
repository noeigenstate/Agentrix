@echo off
rem Opens the folder given (or the current one) as a project in Agentrix, starting it if needed, without holding the terminal.
setlocal
set "folder=%~f1"
if "%~1"=="" set "folder=%CD%"
start "" "%~dp0..\..\..\Agentrix.exe" "%folder%"
