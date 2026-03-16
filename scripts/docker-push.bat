@echo off
REM Docker Push Script for Windows
REM Usage: scripts\docker-push.bat [version]

setlocal enabledelayedexpansion

REM Load configuration
if not exist .dockerhub (
    echo Error: .dockerhub file not found. Please create it with your Docker Hub username.
    exit /b 1
)

REM Get version tag (default: latest)
set VERSION=%1
if "%VERSION%"=="" set VERSION=latest

REM Read Docker Hub username from .dockerhub file
for /f "tokens=2 delims==" %%a in ('findstr /C:"DOCKERHUB_USERNAME" .dockerhub') do set DOCKERHUB_USERNAME=%%a
for /f "tokens=2 delims==" %%a in ('findstr /C:"IMAGE_NAME" .dockerhub') do set IMAGE_NAME=%%a

set FULL_IMAGE_NAME=%DOCKERHUB_USERNAME%/%IMAGE_NAME%:%VERSION%

echo ==========================================
echo Pushing Docker Image to Docker Hub
echo ==========================================
echo Image: %FULL_IMAGE_NAME%
echo.

REM Check if user is logged in to Docker Hub
docker info | findstr /C:"Username" >nul
if errorlevel 1 (
    echo Warning: You may not be logged in to Docker Hub.
    echo Please login first with: docker login
    echo.
    set /p LOGIN="Do you want to login now? (y/n): "
    if /i "%LOGIN%"=="y" (
        docker login
    ) else (
        echo Exiting. Please login and try again.
        exit /b 1
    )
)

REM Push the image
echo Pushing image...
docker push %FULL_IMAGE_NAME%

REM Also push latest tag if version is not latest
if not "%VERSION%"=="latest" (
    docker tag %FULL_IMAGE_NAME% %DOCKERHUB_USERNAME%/%IMAGE_NAME%:latest
    docker push %DOCKERHUB_USERNAME%/%IMAGE_NAME%:latest
    echo Pushed latest tag
)

echo.
echo ==========================================
echo Push completed successfully!
echo ==========================================
echo Image available at: https://hub.docker.com/r/%DOCKERHUB_USERNAME%/%IMAGE_NAME%
echo.

endlocal


