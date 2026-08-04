# Stops the local dev stack. Data in Postgres is kept (named volume) unless
# you pass -Reset, which also deletes it.

param(
    [switch]$Reset
)

$repoRoot = Split-Path $PSScriptRoot -Parent
$monoRoot = Split-Path $repoRoot -Parent
$composeFile = Join-Path $monoRoot "docker-compose.local.yml"

if (-not (Test-Path $composeFile)) {
    Write-Error "docker-compose.local.yml not found at $composeFile. This script expects printobd-nestjs to sit next to printobd-frontend under a common parent folder."
    exit 1
}

if ($Reset) {
    docker compose -f $composeFile down -v
} else {
    docker compose -f $composeFile down
}
