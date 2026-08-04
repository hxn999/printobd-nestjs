# Brings up the full local dev stack (Postgres, Redis, worker, API, frontend)
# in Docker. Safe to re-run - it only creates .env.local files and secrets
# once, and `docker compose up` is idempotent.
#
# This repo (printobd-nestjs) is one of three sibling folders under the
# monorepo root (printobd-nestjs, printobd-frontend, and the root itself,
# which holds docker-compose.local.yml). Paths below are resolved from that
# root, not from this script's own folder.
#
# Usage:
#   ./start-local.ps1            # start everything, build if needed
#   ./start-local.ps1 -Rebuild   # force image rebuild (after Dockerfile changes)
#   ./start-local.ps1 -Reset     # wipe the local Postgres volume and start fresh

param(
    [switch]$Rebuild,
    [switch]$Reset
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path $PSScriptRoot -Parent
$monoRoot = Split-Path $repoRoot -Parent
$composeFile = Join-Path $monoRoot "docker-compose.local.yml"

if (-not (Test-Path $composeFile)) {
    Write-Error "docker-compose.local.yml not found at $composeFile. This script expects printobd-nestjs to sit next to printobd-frontend under a common parent folder."
    exit 1
}

function New-HexSecret([int]$Bytes) {
    $buf = New-Object byte[] $Bytes
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($buf)
    -join ($buf | ForEach-Object { $_.ToString("x2") })
}

function Initialize-EnvFile([string]$ExamplePath, [string]$TargetPath) {
    if (-not (Test-Path $TargetPath)) {
        Copy-Item $ExamplePath $TargetPath
        Write-Host "Created $TargetPath from $(Split-Path $ExamplePath -Leaf)"
    }
}

# 1. Docker Desktop must be running.
try {
    docker info *> $null
    if ($LASTEXITCODE -ne 0) { throw "docker info failed" }
} catch {
    Write-Error "Docker doesn't seem to be running. Start Docker Desktop and try again."
    exit 1
}

# 2. Create .env.local files from the committed examples, if missing.
$backendEnvExample = Join-Path $repoRoot ".env.local.example"
$backendEnv = Join-Path $repoRoot ".env.local"
$frontendEnvExample = Join-Path $monoRoot "printobd-frontend\.env.local.example"
$frontendEnv = Join-Path $monoRoot "printobd-frontend\.env.local"

Initialize-EnvFile $backendEnvExample $backendEnv
Initialize-EnvFile $frontendEnvExample $frontendEnv

# 3. Fill in JWT_SECRET/CSRF_SECRET the first time (env.validation.ts rejects
#    the CHANGE_ME placeholders and requires >=32 chars, distinct values).
$backendEnvContent = Get-Content $backendEnv -Raw
$dirty = $false
if ($backendEnvContent -match "JWT_SECRET=CHANGE_ME") {
    $backendEnvContent = $backendEnvContent -replace "JWT_SECRET=CHANGE_ME[^\r\n]*", ("JWT_SECRET=" + (New-HexSecret 32))
    $dirty = $true
}
if ($backendEnvContent -match "CSRF_SECRET=CHANGE_ME") {
    $backendEnvContent = $backendEnvContent -replace "CSRF_SECRET=CHANGE_ME[^\r\n]*", ("CSRF_SECRET=" + (New-HexSecret 32))
    $dirty = $true
}
if ($dirty) {
    Set-Content -Path $backendEnv -Value $backendEnvContent -NoNewline
    Write-Host "Generated JWT_SECRET / CSRF_SECRET in printobd-nestjs\.env.local"
}

# Warn (don't block) if R2 credentials still need to be filled in.
if ((Get-Content $backendEnv -Raw) -match "R2_ACCESS_KEY_ID=\s*(\r?\n|$)") {
    Write-Warning "R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY are empty in printobd-nestjs\.env.local - the app will boot, but file upload/print endpoints will fail until you copy the dev bucket creds in from printobd-nestjs\.env."
}

# 4. Bring the stack up.
if ($Reset) {
    Write-Host "Resetting: stopping stack and deleting the local Postgres volume..."
    docker compose -f $composeFile down -v
}

$upArgs = @("compose", "-f", $composeFile, "up", "-d")
if ($Rebuild) { $upArgs += "--build" }
docker @upArgs

Write-Host ""
Write-Host "Stack starting. First boot installs npm deps + LibreOffice/Ghostscript" -ForegroundColor Cyan
Write-Host "inside the containers, so it can take a few minutes. Tail logs with:" -ForegroundColor Cyan
Write-Host "  docker compose -f `"$composeFile`" logs -f"
Write-Host ""
Write-Host "Once ready:"
Write-Host "  Frontend:      http://localhost:3000"
Write-Host "  API:           http://localhost:3005/api"
Write-Host "  Swagger docs:  http://localhost:3005/api"
Write-Host "  Health check:  http://localhost:3005/health"
