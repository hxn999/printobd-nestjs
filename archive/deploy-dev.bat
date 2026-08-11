@echo off
REM Double-click to deploy the dev stack. Keeps the window open on exit so you
REM can read the result (and any rollback output) before it disappears.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" -Env dev %*
echo.
pause
