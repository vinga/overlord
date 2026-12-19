@echo off
rem ovr-watch for cmd and PowerShell: runs the bash script beside this file with Git Bash.
rem Not WSL bash (System32\bash.exe) -- it cannot see this Windows path or localhost the same way.
setlocal
set "OVR_BASH=%ProgramFiles%\Git\bin\bash.exe"
if not exist "%OVR_BASH%" for /f "delims=" %%G in ('where git 2^>nul') do if not defined OVR_GIT set "OVR_GIT=%%~dpG"
if not exist "%OVR_BASH%" if defined OVR_GIT set "OVR_BASH=%OVR_GIT%..\bin\bash.exe"
if not exist "%OVR_BASH%" (echo ovr-watch: Git Bash not found 1>&2 & exit /b 127)
"%OVR_BASH%" "%~dp0ovr-watch" %*
exit /b %ERRORLEVEL%
