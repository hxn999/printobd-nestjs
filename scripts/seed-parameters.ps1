# AWS (retired 2026-10-12, VPS migration): this script only talks to AWS and has
# no use while production runs on the VPS. Env values now live in the GitHub
# Environment's ENV_FILE secret, and the observability stack it tunnels to was
# not moved. Kept so the move can be reversed. See docs/vps-deployment.md.

<#
.SYNOPSIS
  One-time bootstrap: push an existing .env file into AWS Parameter Store.

.DESCRIPTION
  Writes one parameter per key under /printobd/<stack>/<KEY>, choosing
  SecureString for anything on the secret list below and String for the rest.
  After this, the AWS console is where env values are edited and the
  `Apply env` workflow is how they reach the host — nothing is maintained on
  the instance by hand any more.

  Run this from YOUR machine, never from CI: it is the one moment the values
  are handled outside the instance, and a GitHub Actions log is the wrong place
  for that. The deploy role deliberately has no Parameter Store write access.

  Values are written verbatim. If a value in the source file is wrapped in
  quotes (SMTP_FROM in the examples is), the quotes are stripped first —
  docker compose's env_file parser strips them at the other end anyway, so
  storing them would mean shipping literal quote characters into the container.
  That is the bug commit df168bb fixed; do not reintroduce it.

.EXAMPLE
  # Dry run first - shows what would be written, values never printed.
  ./scripts/seed-parameters.ps1 -Stack dev -EnvFile .\.env.dev -Region ap-southeast-1 -WhatIf

.EXAMPLE
  ./scripts/seed-parameters.ps1 -Stack prod -EnvFile .\.env.prod -Region ap-southeast-1
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('dev', 'prod', 'obs')]
    [string]$Stack,

    [Parameter(Mandatory = $true)]
    [string]$EnvFile,

    [Parameter(Mandatory = $true)]
    [string]$Region,

    # Overwrite parameters that already exist. Off by default so a re-run
    # cannot silently clobber a value someone corrected in the console.
    [switch]$Overwrite
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
    throw "AWS CLI not found on PATH."
}
if (-not (Test-Path $EnvFile)) {
    throw "No such env file: $EnvFile"
}

# Anything that grants access to money, data or identity. Everything else is a
# String so it is readable in the console at a glance.
$SecretKeys = @(
    'DATABASE_URL'
    'DIRECT_URL'
    'JWT_SECRET'
    'CSRF_SECRET'
    # Write credential for the fleet's software distribution channel: whoever
    # holds it can register a release for every print client in the field.
    'RELEASE_REGISTRY_TOKEN'
    'REDIS_PASSWORD'
    'R2_ACCESS_KEY_ID'
    'R2_SECRET_ACCESS_KEY'
    'AAMARPAY_STORE_ID'
    'AAMARPAY_SIGNATURE_KEY'
    'SMTP_USER'
    'SMTP_PASS'
    'GF_SECURITY_ADMIN_PASSWORD'
)

$prefix = "/printobd/$Stack"
$written = 0
$skipped = 0

foreach ($line in Get-Content -LiteralPath $EnvFile) {
    $trimmed = $line.Trim()
    if ($trimmed -eq '' -or $trimmed.StartsWith('#')) { continue }

    $split = $trimmed.IndexOf('=')
    if ($split -lt 1) { continue }

    $key = $trimmed.Substring(0, $split).Trim()
    $value = $trimmed.Substring($split + 1)

    if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') {
        Write-Warning "skipping '$key': not a valid env var name"
        continue
    }

    # See the note in the help block.
    if ($value.Length -ge 2) {
        if (($value.StartsWith('"') -and $value.EndsWith('"')) -or
            ($value.StartsWith("'") -and $value.EndsWith("'"))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
    }

    if ($value -eq '') {
        # Parameter Store rejects empty values, and env.validation.ts treats an
        # empty required key as missing anyway - so an empty line here is
        # almost always an unfilled template, not an intentional value.
        Write-Warning "skipping '$key': value is empty - fill it in or leave the key out"
        $skipped++
        continue
    }

    $type = if ($SecretKeys -contains $key) { 'SecureString' } else { 'String' }
    $name = "$prefix/$key"

    if ($PSCmdlet.ShouldProcess($name, "put-parameter ($type)")) {
        # Not $args: that is an automatic variable and assigning to it here
        # would shadow the script's own arguments.
        $cliArgs = @(
            'ssm', 'put-parameter',
            '--region', $Region,
            '--name', $name,
            '--type', $type,
            '--value', $value,
            '--output', 'text',
            '--query', 'Version'
        )
        if ($Overwrite) { $cliArgs += '--overwrite' }

        $version = & { $ErrorActionPreference = 'Continue'; aws @cliArgs 2>&1 }
        if ($LASTEXITCODE -ne 0) {
            if ("$version" -match 'ParameterAlreadyExists') {
                Write-Warning "$name already exists - re-run with -Overwrite to replace it"
                $skipped++
                continue
            }
            throw "put-parameter failed for ${name}: $version"
        }
        Write-Host ("  {0,-14} {1}  (v{2})" -f $type, $name, $version) -ForegroundColor Green
        $written++
    }
}

Write-Host ""
Write-Host "$written written, $skipped skipped under $prefix/" -ForegroundColor Cyan
Write-Host "Next: run the 'Apply env' workflow for '$Stack' in diff-only mode." -ForegroundColor Cyan
Write-Host "It should report no changes - that proves the host and Parameter Store agree." -ForegroundColor Cyan
