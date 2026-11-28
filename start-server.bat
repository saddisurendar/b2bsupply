@echo off
setlocal
cd /d "%~dp0"
title B2BSupply PostgreSQL Server
where node >nul 2>&1
if errorlevel 1 (
  echo Install Node.js with support for --env-file-if-exists.
  pause
  exit /b 1
)
call npm.cmd start
pause
