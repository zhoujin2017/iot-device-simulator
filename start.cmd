@echo off
cd /d "%~dp0"
if not exist node_modules\mqtt (
  call npm.cmd ci
  if errorlevel 1 goto failed
)
call npm.cmd start
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
