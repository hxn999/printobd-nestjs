@echo off
REM Docker Build Script for Windows
REM Usage: scripts\docker-build.bat [version]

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
echo Building Docker Image
echo ==========================================
echo Image: %FULL_IMAGE_NAME%
echo.

REM Build the image
echo Building image...
docker build -t %FULL_IMAGE_NAME% -f Dockerfile .

REM Also tag as latest if version is not latest
if not "%VERSION%"=="latest" (
    docker tag %FULL_IMAGE_NAME% %DOCKERHUB_USERNAME%/%IMAGE_NAME%:latest
    echo Tagged as latest
)

echo.
echo ==========================================
echo Build completed successfully!
echo ==========================================
echo Image: %FULL_IMAGE_NAME%
echo.
echo To push to Docker Hub, run:
echo   docker push %FULL_IMAGE_NAME%
if not "%VERSION%"=="latest" (
    echo   docker push %DOCKERHUB_USERNAME%/%IMAGE_NAME%:latest
)

endlocal


