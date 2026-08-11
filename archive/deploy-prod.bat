@echo off
REM Double-click to deploy production. The script still requires the 'main'
REM branch, a clean working tree, and a typed confirmation before it proceeds.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" -Env prod %*
echo.
pause
