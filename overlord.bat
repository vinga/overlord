@echo off
rem (Re)start Overlord. Double-click, or run "overlord" / "overlord --server-only".
node "%~dp0bin\ovr-start.mjs" %*
set "rc=%ERRORLEVEL%"
rem On failure keep a double-clicked window open so the error can be read.
if not "%rc%"=="0" pause
exit /b %rc%
