@echo off
REM Complete Docker Build and Push Script for Windows
REM Usage: scripts\docker-build-push.bat [version]

setlocal

set VERSION=%1
if "%VERSION%"=="" set VERSION=latest

echo ==========================================
echo Docker Build and Push Script
echo ==========================================
echo.

REM Build
call scripts\docker-build.bat %VERSION%

REM Push
call scripts\docker-push.bat %VERSION%

echo.
echo ==========================================
echo All done! Image is now on Docker Hub
echo ==========================================

endlocal


