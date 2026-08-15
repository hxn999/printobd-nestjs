<#
.SYNOPSIS
  One-command build -> test -> push -> migrate -> deploy for printobd-nestjs.

.DESCRIPTION
  Ten fail-fast stages, all driven from this PC:

    1  Preflight      tooling, config, git state, prod guard rails
    2  Static gate    lint, typecheck, unit tests
    3  Build          API + worker images, tagged <env>-<sha>
    4  Container test throwaway Postgres/Redis, migrate, smoke the real images
    5  Push           non-interactive Docker Hub login + push
    6  Migrate        prisma migrate deploy against the target Neon database
    7  Sync           scp compose files to EC2, render .env from Parameter Store
    8  Snapshot       record the currently running tag for rollback
    9  Roll           compose pull + up -d for this environment's stack
   10  Verify         poll https://<API_HOST>/health, auto-rollback on failure

  Nothing is pushed unless stages 2-4 pass, so a broken build never reaches
  Docker Hub, let alone the server.

  Requires Windows PowerShell 5.1 or later.

.PARAMETER Environment
  dev or prod. Selects the compose project (printobd-dev / printobd-prod), the
  image tag prefix, the Neon database and the hostname. May be abbreviated -Env.

.PARAMETER DryRun
  Print every command that would run and change nothing.

.PARAMETER SkipTests
  Skip stages 2 and 4. Emergency use only - it removes the entire safety net.

.PARAMETER Rollback
  Redeploy the last known-good tag for this environment and stop. Builds,
  tests, pushes and migrations are all skipped.

.EXAMPLE
  .\deploy\deploy.ps1 -Env dev
  .\deploy\deploy.ps1 -Env prod -DryRun
  .\deploy\deploy.ps1 -Env prod -Rollback
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('dev', 'prod')]
  [Alias('Env')]
  [string]$Environment,

  [switch]$DryRun,
  [switch]$SkipTests,
  [switch]$Rollback
)

$ErrorActionPreference = 'Stop'

$ScriptDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent $ScriptDir
Set-Location $RepoRoot

# ── Output helpers ────────────────────────────────────────────────────────────

$script:StageNo = 0
function Write-Stage([string]$Title) {
  $script:StageNo++
  Write-Host ''
  Write-Host ('-' * 72) -ForegroundColor DarkCyan
  Write-Host ("  {0}  {1}" -f $script:StageNo, $Title) -ForegroundColor Cyan
  Write-Host ('-' * 72) -ForegroundColor DarkCyan
}
function Write-Info([string]$m) { Write-Host "   $m" -ForegroundColor Gray }
function Write-Ok([string]$m) { Write-Host "   OK   $m" -ForegroundColor Green }
function Write-Warn2([string]$m) { Write-Host "   !    $m" -ForegroundColor Yellow }
function Fail([string]$m) {
  Write-Host ''
  Write-Host "   FAILED: $m" -ForegroundColor Red
  Write-Host ''
  exit 1
}

<#
  Runs a native executable, echoing the command first. Output streams to the
  console (so you see lint/test/build progress). Honours -DryRun. Throws unless
  -AllowFailure. $LASTEXITCODE is left intact for the caller.
#>
function Invoke-Step {
  param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [string]$ErrorMessage = '',
    [switch]$AllowFailure,
    [switch]$AlwaysRun   # run even under -DryRun (read-only probes)
  )
  Write-Host "   > $Exe $($Arguments -join ' ')" -ForegroundColor DarkGray
  if ($DryRun -and -not $AlwaysRun) { return }

  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0 -and -not $AllowFailure) {
    if ($ErrorMessage -eq '') { $ErrorMessage = "$Exe exited with code $LASTEXITCODE" }
    Fail $ErrorMessage
  }
}

<#
  Runs a native command, discarding all output, and returns its exit code.

  Windows PowerShell 5.1 wraps every stderr line from a native exe in an
  ErrorRecord, which under $ErrorActionPreference='Stop' aborts the script with
  a NativeCommandError stack trace instead of our own message. Dropping to
  'Continue' for the duration keeps the failure ours to report.
#>
function Invoke-Quiet {
  param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Exe @Arguments 2>$null | Out-Null
    return $LASTEXITCODE
  }
  finally { $ErrorActionPreference = $previous }
}

# Captures stdout as a string instead of streaming it. For `ssh ... echo` probes.
# Same stderr caveat as Invoke-Quiet, hence the same guard.
function Invoke-Capture {
  param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )
  Write-Host "   > $Exe $($Arguments -join ' ')" -ForegroundColor DarkGray
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $Exe @Arguments 2>$null
    return (($out | Out-String).Trim())
  }
  finally { $ErrorActionPreference = $previous }
}

# ═══════════════════════════════════════════════════════════════════════════
#  1  Preflight
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage 'Preflight'

if ($DryRun) { Write-Warn2 'DRY RUN - no image, registry, database or host will be touched.' }

$configPath = Join-Path $ScriptDir 'deploy.config.ps1'
if (-not (Test-Path $configPath)) {
  Fail 'deploy.config.ps1 not found. Copy deploy.config.example.ps1 to deploy.config.ps1 and fill it in.'
}
. $configPath

foreach ($required in 'DOCKERHUB_USER', 'DOCKERHUB_TOKEN', 'EC2_HOST', 'EC2_USER', 'SSH_KEY', 'REMOTE_DIR', 'ENVIRONMENTS') {
  if (-not (Test-Path "Variable:\$required")) {
    Fail "deploy.config.ps1 does not define `$$required."
  }
  $value = Get-Variable -Name $required -ValueOnly
  if ($null -eq $value -or ($value -is [string] -and $value.Trim() -eq '')) {
    Fail "deploy.config.ps1 leaves `$$required empty."
  }
}

if (-not $ENVIRONMENTS.ContainsKey($Environment)) {
  Fail "deploy.config.ps1 has no `$ENVIRONMENTS entry for '$Environment'."
}
$EnvConfig = $ENVIRONMENTS[$Environment]
foreach ($k in 'API_HOST', 'DIRECT_URL') {
  if (-not $EnvConfig.ContainsKey($k) -or [string]::IsNullOrWhiteSpace($EnvConfig[$k])) {
    Fail "deploy.config.ps1: `$ENVIRONMENTS['$Environment']['$k'] is missing or empty."
  }
}
$ApiHost = $EnvConfig['API_HOST']

foreach ($tool in 'docker', 'git', 'ssh', 'scp', 'npm', 'npx') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    Fail "'$tool' is not on PATH."
  }
}
Write-Ok 'docker, git, ssh, scp, npm, npx present'

if ((Invoke-Quiet -Exe 'docker' -Arguments @('info')) -ne 0) {
  Fail 'Docker daemon is not reachable. Start Docker Desktop and wait for it to report "Engine running", then retry.'
}
if ((Invoke-Quiet -Exe 'docker' -Arguments @('compose', 'version')) -ne 0) {
  Fail "This script needs Compose v2 ('docker compose'), which your Docker install does not provide."
}
Write-Ok 'Docker daemon + Compose v2 reachable'

if (-not (Test-Path $SSH_KEY)) { Fail "SSH key not found at $SSH_KEY" }
Write-Ok "SSH key present ($SSH_KEY)"

$Sha = (& git rev-parse --short HEAD).Trim()
$Branch = (& git rev-parse --abbrev-ref HEAD).Trim()
$Dirty = @(& git status --porcelain).Count -gt 0
$Tag = "$Environment-$Sha"
$LatestTag = "$Environment-latest"

Write-Info "branch=$Branch  commit=$Sha  tag=$Tag  host=$ApiHost"

if ($Dirty) {
  Write-Warn2 'Working tree has uncommitted changes - the image will not correspond to any commit.'
  if ($Environment -eq 'prod' -and -not $DryRun -and -not $Rollback) {
    Fail 'Refusing to build a production image from a dirty working tree. Commit or stash first.'
  }
}

if ($Environment -eq 'prod' -and -not $DryRun -and -not $Rollback) {
  if ($Branch -ne 'main') {
    Fail "Production deploys must come from 'main' (currently on '$Branch')."
  }
  Write-Host ''
  Write-Host "   About to deploy $Tag to PRODUCTION ($ApiHost)." -ForegroundColor Yellow
  $answer = Read-Host '   Type "deploy prod" to continue'
  if ($answer -ne 'deploy prod') { Fail 'Cancelled.' }
}

$SshArgs = @('-i', $SSH_KEY, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', "$EC2_USER@$EC2_HOST")
$ScpArgs = @('-i', $SSH_KEY, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15')
$Project = "printobd-$Environment"

$probe = Invoke-Capture -Exe 'ssh' -Arguments ($SshArgs + @('echo ssh-ok'))
if ($probe -notmatch 'ssh-ok') { Fail "Cannot SSH to $EC2_USER@$EC2_HOST - got: $probe" }
Write-Ok "SSH to $EC2_USER@$EC2_HOST"

# ── Shared deploy primitives ──────────────────────────────────────────────────

# Every compose invocation on the host needs the same four variables; keeping
# them in one place stops deploy and rollback from ever drifting apart.
function Get-RemoteComposeCommand([string]$RollTag, [string]$Subcommand) {
  $vars = "STACK=$Environment IMAGE_TAG=$RollTag API_HOST=$ApiHost DOCKERHUB_USER=$DOCKERHUB_USER"
  return "cd $REMOTE_DIR && $vars docker compose -p $Project -f docker-compose.app.yml $Subcommand"
}

function Invoke-Roll([string]$RollTag) {
  $pull = Get-RemoteComposeCommand $RollTag 'pull --quiet'
  $up = Get-RemoteComposeCommand $RollTag 'up -d --remove-orphans'
  Invoke-Step -Exe 'ssh' -Arguments ($SshArgs + @("$pull && $up")) -ErrorMessage "compose up failed for tag $RollTag"
}

function Test-Health([int]$TimeoutSeconds = 120) {
  if ($DryRun) {
    Write-Info "would poll https://$ApiHost/health for up to ${TimeoutSeconds}s"
    return $true
  }

  Write-Info "polling https://$ApiHost/health (up to ${TimeoutSeconds}s)"
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $lastError = 'no attempt made'

  while ((Get-Date) -lt $deadline) {
    try {
      $resp = Invoke-WebRequest -Uri "https://$ApiHost/health" -TimeoutSec 10 -UseBasicParsing
      if ($resp.StatusCode -eq 200) {
        $body = $resp.Content | ConvertFrom-Json
        if ($body.status -eq 'ok') {
          Write-Host ''
          Write-Ok "https://$ApiHost/health -> ok (database + redis up)"
          return $true
        }
        $lastError = "body.status=$($body.status)"
      }
      else {
        $lastError = "HTTP $($resp.StatusCode)"
      }
    }
    catch {
      $lastError = $_.Exception.Message
    }
    Write-Host '.' -NoNewline -ForegroundColor DarkGray
    Start-Sleep -Seconds 5
  }

  Write-Host ''
  Write-Warn2 "health check never went green. Last result: $lastError"
  return $false
}

function Get-LastGoodTag {
  $t = Invoke-Capture -Exe 'ssh' -Arguments ($SshArgs + @("cat $REMOTE_DIR/.last-good-$Environment 2>/dev/null || true"))
  return $t.Trim()
}

# ── Rollback short-circuit ────────────────────────────────────────────────────

if ($Rollback) {
  Write-Stage "Rollback $Environment"
  $lastGood = Get-LastGoodTag
  if ([string]::IsNullOrWhiteSpace($lastGood)) {
    Fail "No $REMOTE_DIR/.last-good-$Environment on the host - nothing to roll back to."
  }
  Write-Info "restoring $lastGood"
  Invoke-Roll $lastGood
  if (-not (Test-Health)) { Fail "Rollback to $lastGood did not become healthy. Inspect the host." }
  Write-Host ''
  Write-Host "   Rolled $Environment back to $lastGood" -ForegroundColor Green
  exit 0
}

# ═══════════════════════════════════════════════════════════════════════════
#  2  Static gate
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage 'Static gate - lint, typecheck, unit tests'

if ($SkipTests) {
  Write-Warn2 'SKIPPED (-SkipTests). You are deploying unverified code.'
}
else {
  # Lint is report-only by default: the codebase carries ~720 pre-existing
  # ESLint errors (mostly formatting, `npm run lint` auto-fixes the bulk), and
  # a gate that fails on day one just trains everyone to pass -SkipTests. Clear
  # the backlog, then set $STRICT_LINT = $true in deploy.config.ps1 to enforce.
  $strictLint = $false
  if (Test-Path 'Variable:\STRICT_LINT') { $strictLint = [bool](Get-Variable -Name 'STRICT_LINT' -ValueOnly) }

  if ($strictLint) {
    Invoke-Step -Exe 'npm' -Arguments @('run', 'lint:ci') -ErrorMessage 'ESLint reported problems.'
    Write-Ok 'lint (enforced)'
  }
  else {
    Invoke-Step -Exe 'npm' -Arguments @('run', 'lint:ci') -AllowFailure
    if ($LASTEXITCODE -ne 0) { Write-Warn2 'lint reported problems (not blocking - see $STRICT_LINT in deploy.config.ps1)' }
    else { Write-Ok 'lint' }
  }

  # These two are hard gates and are expected to stay green.
  Invoke-Step -Exe 'npm' -Arguments @('run', 'typecheck') -ErrorMessage 'TypeScript reported errors.'
  Write-Ok 'typecheck'
  # Runs with --coverage so the ratcheted thresholds in package.json
  # (docs/hardening-plan.md, Tier 6) gate the deploy: 90% on src/payments,
  # 95% on src/lib/cost.ts and the env validator, and a floor under
  # src/auth that is raised as the Tier 2 gaps close. Note jest applies
  # "global" only to files NOT matched by a path threshold, which is why
  # that number is the low one.
  Invoke-Step -Exe 'npm' -Arguments @('run', 'test:cov', '--', '--silent') -ErrorMessage 'Unit tests failed or coverage dropped below the threshold in package.json.'
  Write-Ok 'unit tests + coverage thresholds'

  # Dependency advisories (docs/hardening-plan.md #38). Report-only for the
  # same reason as lint below-the-line: `npm audit --audit-level=high`
  # currently reports 50+ findings, almost all transitive through @nestjs/cli,
  # prisma and the swc toolchain, and a hard gate on day one just trains
  # everyone to pass -SkipTests. Clear the backlog with `npm audit fix`, then
  # set $STRICT_AUDIT = $true in deploy.config.ps1 to enforce.
  $strictAudit = $false
  if (Test-Path 'Variable:\STRICT_AUDIT') { $strictAudit = [bool](Get-Variable -Name 'STRICT_AUDIT' -ValueOnly) }

  if ($strictAudit) {
    Invoke-Step -Exe 'npm' -Arguments @('audit', '--audit-level=high') -ErrorMessage 'npm audit reported high-severity advisories.'
    Write-Ok 'npm audit (enforced)'
  }
  else {
    Invoke-Step -Exe 'npm' -Arguments @('audit', '--audit-level=high') -AllowFailure
    if ($LASTEXITCODE -ne 0) { Write-Warn2 'npm audit reported high-severity advisories (not blocking - see $STRICT_AUDIT in deploy.config.ps1)' }
    else { Write-Ok 'npm audit' }
  }

  # Secret scan (docs/hardening-plan.md #38 — `ec2/` shipped real host
  # credentials before being untracked; they're still in git history, and
  # nothing previously stopped the next secret from being committed).
  # Report-only like lint above: a hard gate on day one just trains everyone
  # to pass -SkipTests, and gitleaks may not be on every dev machine yet.
  if (Get-Command gitleaks -ErrorAction SilentlyContinue) {
    Invoke-Step -Exe 'gitleaks' -Arguments @('detect', '--source', '.', '--no-banner', '--redact') -AllowFailure
    if ($LASTEXITCODE -ne 0) { Write-Warn2 'gitleaks found possible secrets (not blocking yet - see docs/hardening-plan.md #38)' }
    else { Write-Ok 'gitleaks' }
  }
  else {
    Write-Warn2 'gitleaks not installed - skipping secret scan (https://github.com/gitleaks/gitleaks)'
  }

  # Schema-vs-migration drift (docs/hardening-plan.md #40) used to run here,
  # against the migrations folder. It has moved to stage 4, where it diffs
  # schema.prisma against the throwaway database the migration history was just
  # applied to. Two reasons:
  #   - Prisma 7 removed --to-schema-datamodel (it is --to-schema now), so the
  #     old invocation could never have passed on this toolchain.
  #   - --from-migrations replays the history into a shadow database, which means
  #     re-attempting the broken #39 migration on every run.
  # Diffing from the applied result is equivalent in meaning and stronger: it
  # compares against what the database actually ended up looking like.

  # Migration naming convention (docs/hardening-plan.md #41). Only checks
  # folders this branch actually added - the six pre-existing "..._init"
  # migrations are already applied and stay as-is (see prisma/MIGRATIONS.md).
  $mergeBase = Invoke-Capture -Exe 'git' -Arguments @('merge-base', 'HEAD', 'origin/main')
  if ([string]::IsNullOrWhiteSpace($mergeBase)) {
    Write-Warn2 'no origin/main to diff against - skipping migration naming check'
  }
  else {
    $addedMigrations = @(Invoke-Capture -Exe 'git' -Arguments @('diff', '--name-only', '--diff-filter=A', $mergeBase, '--', 'prisma/migrations/*/migration.sql')) -split "`n" | Where-Object { $_ -ne '' }
    $genericAdds = $addedMigrations | Where-Object { $_ -match '/\d+_(init|update|fix|migration)/' }
    if ($genericAdds) {
      Fail "Generic migration name(s) added on this branch: $($genericAdds -join ', '). Use a descriptive suffix - see prisma/MIGRATIONS.md#naming."
    }
    Write-Ok 'no generically-named migrations added on this branch'
  }
}

# ═══════════════════════════════════════════════════════════════════════════
#  3  Build
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage "Build images ($Tag)"

$ApiImage = "$DOCKERHUB_USER/printo"
$WorkerImage = "$DOCKERHUB_USER/worker"

$env:DOCKER_BUILDKIT = '1'

# Warm the layer cache from the previous <env>-latest. This keeps the worker's
# ~1 GB LibreOffice layer out of every rebuild. Best-effort: the very first
# build has no such tag yet, so failure here is expected and ignored.
Invoke-Step -Exe 'docker' -Arguments @('pull', '--quiet', "${ApiImage}:$LatestTag") -AllowFailure -AlwaysRun
Invoke-Step -Exe 'docker' -Arguments @('pull', '--quiet', "${WorkerImage}:$LatestTag") -AllowFailure -AlwaysRun

# --load is required when the active buildx builder uses the `docker-container`
# driver (Docker Desktop's default): without it the result stays in the build
# cache and stage 4 would run the PREVIOUS image. It is harmless on the plain
# `docker` driver.
Invoke-Step -Exe 'docker' -Arguments @(
  'build', '-f', 'docker/Dockerfile',
  '--load',
  '--build-arg', 'BUILDKIT_INLINE_CACHE=1',
  '--cache-from', "${ApiImage}:$LatestTag",
  '-t', "${ApiImage}:$Tag",
  '-t', "${ApiImage}:$LatestTag",
  '.'
) -ErrorMessage 'API image build failed.'
Write-Ok "${ApiImage}:$Tag"

Invoke-Step -Exe 'docker' -Arguments @(
  'build', '-f', 'docker/Dockerfile.worker',
  '--load',
  '--build-arg', 'BUILDKIT_INLINE_CACHE=1',
  '--cache-from', "${WorkerImage}:$LatestTag",
  '-t', "${WorkerImage}:$Tag",
  '-t', "${WorkerImage}:$LatestTag",
  '.'
) -ErrorMessage 'Worker image build failed.'
Write-Ok "${WorkerImage}:$Tag"

# ═══════════════════════════════════════════════════════════════════════════
#  4  Container test
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage 'Container test - real images, throwaway Postgres + Redis'

$TestFile = @('-f', 'docker/docker-compose.test.yml', '--project-directory', '.')
$TestDbUrl = 'postgresql://printobd:printobd@localhost:5433/printobd_test'

function Stop-TestStack {
  Write-Info 'tearing down the test stack'
  Invoke-Quiet -Exe 'docker' -Arguments (@('compose') + $TestFile + @('down', '-v', '--remove-orphans')) | Out-Null
}

# A container may not exist yet on the first poll, so this must tolerate failure.
function Get-DockerInspect([string]$Container, [string]$Format) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $v = & docker inspect -f $Format $Container 2>$null
    return (($v | Out-String).Trim())
  }
  finally { $ErrorActionPreference = $previous }
}

# Polls a container's healthcheck, failing fast (with logs) if it exits first.
function Wait-ContainerHealthy {
  param([string]$Container, [string]$Service, [int]$TimeoutSeconds)

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if ((Get-DockerInspect $Container '{{.State.Running}}') -eq 'false') {
      Write-Host ''
      & docker compose @TestFile logs --tail 80 $Service
      Fail "The '$Service' container exited during startup (logs above; a failed env validation is the usual cause)."
    }
    if ((Get-DockerInspect $Container '{{.State.Health.Status}}') -eq 'healthy') { return }
    Write-Host '.' -NoNewline -ForegroundColor DarkGray
    Start-Sleep -Seconds 3
  }
  Write-Host ''
  & docker compose @TestFile logs --tail 80 $Service
  Fail "The '$Service' container never became healthy within ${TimeoutSeconds}s."
}

if ($SkipTests) {
  Write-Warn2 'SKIPPED (-SkipTests). Unverified images will be pushed.'
}
elseif ($DryRun) {
  Write-Info 'would: compose up postgres/redis -> prisma migrate deploy -> compose up api/worker -> npm run test:e2e -> compose down -v'
}
else {
  $env:IMAGE_TAG = $Tag
  $env:DOCKERHUB_USER = $DOCKERHUB_USER

  try {
    Stop-TestStack   # clear anything an aborted previous run left behind

    Invoke-Step -Exe 'docker' -Arguments (@('compose') + $TestFile + @('up', '-d', 'postgres', 'redis')) `
      -ErrorMessage 'Could not start the test Postgres/Redis.'

    Write-Info 'waiting for postgres + redis'
    Wait-ContainerHealthy -Container 'printobd-test-postgres-1' -Service 'postgres' -TimeoutSeconds 90
    Wait-ContainerHealthy -Container 'printobd-test-redis-1' -Service 'redis' -TimeoutSeconds 60
    Write-Host ''
    Write-Ok 'postgres + redis healthy'

    # Migrations run from the host toolchain: the runtime images deliberately
    # ship without the Prisma CLI. Because the harness starts from an EMPTY
    # database every run, this also proves the full migration history still
    # applies cleanly before stage 6 touches Neon.
    $env:DATABASE_URL = $TestDbUrl

    # docs/hardening-plan.md #39. 20260714000000_aamarpay_default_gateway was
    # committed against "PaymentTransaction" while the table is snake_case, so
    # its SQL can never succeed on ANY database. It is superseded by
    # 20260728000000, and deliberately left byte-identical so its checksum still
    # matches the rows already recorded in real environments (see that file's
    # header). The consequence for THIS stage is that the throwaway database is
    # empty every run, so the broken statement is re-attempted every run and
    # takes the whole gate down with it.
    #
    # `resolve --applied` records it WITHOUT executing its SQL — the same
    # one-time step each real environment needs. It must run BEFORE deploy:
    # once deploy has tried and failed, Prisma refuses everything with P3009
    # and the migration can only be un-stuck by hand.
    Invoke-Step -Exe 'npx' -Arguments @('prisma', 'migrate', 'resolve', '--applied', '20260714000000_aamarpay_default_gateway') `
      -ErrorMessage 'Could not pre-resolve the superseded aamarpay migration (#39). See prisma/migrations/20260728000000_fix_payment_transaction_gateway_default/migration.sql.'
    Write-Ok 'pre-resolved 20260714000000 (superseded, invalid SQL)'

    Invoke-Step -Exe 'npx' -Arguments @('prisma', 'migrate', 'deploy') `
      -ErrorMessage 'Migrations failed against the throwaway database.'
    Write-Ok 'prisma migrate deploy (from empty)'

    # Idempotency (docs/hardening-plan.md #43): migrate + seed again against
    # the same database. Neither should error or change anything - a backfill
    # migration or a seed that isn't safe to re-run would fail here instead
    # of on the second `deploy.ps1` run against a real environment.
    Invoke-Step -Exe 'npx' -Arguments @('prisma', 'migrate', 'deploy') `
      -ErrorMessage 'Migrations are not idempotent - a second deploy against the same database failed. See prisma/MIGRATIONS.md#idempotency.'
    Invoke-Step -Exe 'npx' -Arguments @('prisma', 'db', 'seed') `
      -ErrorMessage 'Seed failed on first run against the throwaway database.'
    Invoke-Step -Exe 'npx' -Arguments @('prisma', 'db', 'seed') `
      -ErrorMessage 'Seed is not idempotent - running it twice failed. See prisma/MIGRATIONS.md#idempotency.'
    Write-Ok 'migrate deploy + db seed are idempotent'

    # Schema-vs-migration drift (docs/hardening-plan.md #40), moved here from
    # stage 2 - see the note there. DATABASE_URL still points at the throwaway
    # database, which now holds exactly what the migration history produces, so
    # any difference from schema.prisma is real drift. --exit-code: 2 = drift.
    Invoke-Step -Exe 'npx' -Arguments @(
      'prisma', 'migrate', 'diff',
      '--from-config-datasource',
      '--to-schema', './prisma/schema.prisma',
      '--exit-code'
    ) -ErrorMessage 'schema.prisma has drifted from the migration history - see prisma/MIGRATIONS.md#drift.'
    Write-Ok 'schema matches migration history'

    Invoke-Step -Exe 'docker' -Arguments (@('compose') + $TestFile + @('up', '-d', 'api', 'worker')) `
      -ErrorMessage 'Could not start the api/worker containers.'

    Write-Info 'waiting for the API healthcheck'
    Wait-ContainerHealthy -Container 'printobd-test-api-1' -Service 'api' -TimeoutSeconds 120
    Write-Host ''
    Write-Ok 'api container healthy (/health green inside the container)'

    # The worker refreshes its heartbeat only while it is running AND Redis
    # answers PING, so 'healthy' here means it really is consuming the queue.
    Write-Info 'waiting for the worker heartbeat'
    Wait-ContainerHealthy -Container 'printobd-test-worker-1' -Service 'worker' -TimeoutSeconds 90
    Write-Host ''
    Write-Ok 'worker connected to Redis and consuming'

    $env:E2E_BASE_URL = 'http://localhost:3105'
    Invoke-Step -Exe 'npm' -Arguments @('run', 'test:e2e') `
      -ErrorMessage 'End-to-end smoke test failed against the built image.'
    Write-Ok 'e2e smoke test'
  }
  finally {
    Stop-TestStack
    Remove-Item Env:\E2E_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:\IMAGE_TAG -ErrorAction SilentlyContinue
  }
}

# ═══════════════════════════════════════════════════════════════════════════
#  5  Push
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage 'Push to Docker Hub'

if ($DryRun) {
  Write-Info "would: docker login -u $DOCKERHUB_USER --password-stdin"
  Write-Info "would: docker push ${ApiImage}:$Tag and :$LatestTag"
  Write-Info "would: docker push ${WorkerImage}:$Tag and :$LatestTag"
}
else {
  # --password-stdin keeps the token out of the process table and shell history.
  $DOCKERHUB_TOKEN | & docker login -u $DOCKERHUB_USER --password-stdin
  if ($LASTEXITCODE -ne 0) { Fail 'Docker Hub login failed. Check $DOCKERHUB_TOKEN in deploy.config.ps1.' }
  Write-Ok "logged in as $DOCKERHUB_USER"

  foreach ($ref in "${ApiImage}:$Tag", "${ApiImage}:$LatestTag", "${WorkerImage}:$Tag", "${WorkerImage}:$LatestTag") {
    Invoke-Step -Exe 'docker' -Arguments @('push', $ref) -ErrorMessage "Failed to push $ref"
  }
  Write-Ok 'all four tags pushed'
}

# ═══════════════════════════════════════════════════════════════════════════
#  6  Migrate
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage "Migrate the $Environment database (Neon)"

# Neon is publicly reachable, so migrations run from here - no SSH hop, and the
# runtime images stay free of the Prisma CLI. DIRECT_URL is the UNPOOLED string;
# `migrate deploy` must not go through PgBouncer.
if ($DryRun) {
  Write-Info 'would: npx prisma migrate status, then npx prisma migrate deploy'
}
else {
  $env:DATABASE_URL = $EnvConfig['DIRECT_URL']
  try {
    Write-Info 'current migration status:'
    & npx prisma migrate status
    $statusCode = $LASTEXITCODE

    if ($Environment -eq 'prod' -and $statusCode -ne 0) {
      Write-Host ''
      Write-Warn2 'The production database is behind the migration history (see above).'
      $answer = Read-Host '   Type "migrate" to apply these migrations to PRODUCTION'
      if ($answer -ne 'migrate') { Fail 'Cancelled before migrating production.' }
    }

    # `migrate deploy` takes a 10s-timeout Postgres advisory lock, so a
    # migration still running elsewhere (another deploy, a local `migrate dev`)
    # makes this fail immediately rather than wait. Retry a few times before
    # giving up - this is for that kind of short-lived contention, not a
    # permanently stuck lock (see docs/todo/DEPLOY_CHECKLIST.md).
    $maxAttempts = 3
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
      Invoke-Step -Exe 'npx' -Arguments @('prisma', 'migrate', 'deploy') -AllowFailure
      if ($LASTEXITCODE -eq 0) { break }
      if ($attempt -ge $maxAttempts) {
        Fail "Migration failed after $maxAttempts attempts. The stack was NOT rolled - the previous version is still serving traffic."
      }
      Write-Warn2 "migrate deploy failed, retrying ($($attempt + 1)/$maxAttempts) in 15s..."
      Start-Sleep -Seconds 15
    }
    Write-Ok 'database schema up to date'
  }
  finally {
    Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
  }
}

# ═══════════════════════════════════════════════════════════════════════════
#  7  Sync compose files
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage 'Sync compose files to EC2'

Write-Info 'This is how compose changes reach the server: edit the YAML here, redeploy, done.'
Write-Info 'Env values are NOT sent from here - the host renders them from AWS Parameter Store.'

Invoke-Step -Exe 'ssh' -Arguments ($SshArgs + @("mkdir -p $REMOTE_DIR"))
Invoke-Step -Exe 'scp' -Arguments ($ScpArgs + @(
    'docker/docker-compose.app.yml',
    'docker/docker-compose.edge.yml',
    'deploy/remote/render-env.sh',
    "${EC2_USER}@${EC2_HOST}:$REMOTE_DIR/"
  )) -ErrorMessage 'Failed to copy the compose files to the host.'
Write-Ok "docker-compose.app.yml + docker-compose.edge.yml + render-env.sh -> $REMOTE_DIR"

# Same source of truth as the Actions path, so break-glass and normal deploys
# can never disagree about what the environment contains. The values are read on
# the host with the instance role - nothing passes through this PC.
if (-not $DryRun) {
  Write-Info "Rendering .env.$Environment from /printobd/$Environment/ in Parameter Store"
  $renderCmd = "cd $REMOTE_DIR && VALIDATE_IMAGE=- bash render-env.sh $Environment apply"
  Invoke-Step -Exe 'ssh' -Arguments ($SshArgs + @($renderCmd)) `
    -ErrorMessage "Could not render $REMOTE_DIR/.env.$Environment from Parameter Store. See docs/parameter-store.md."
  Write-Ok ".env.$Environment rendered on the host"
}

# ═══════════════════════════════════════════════════════════════════════════
#  8  Snapshot the current tag
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage 'Record rollback point'

$PreviousTag = ''
if ($DryRun) {
  Write-Info "would read $REMOTE_DIR/.last-good-$Environment"
}
else {
  $PreviousTag = Get-LastGoodTag
  if ([string]::IsNullOrWhiteSpace($PreviousTag)) {
    $PreviousTag = ''
    Write-Warn2 'No known-good tag recorded yet - this looks like the first deploy of this environment, so stage 10 will have nothing to roll back to.'
  }
  else {
    Write-Ok "last known-good: $PreviousTag"
  }
}

# ═══════════════════════════════════════════════════════════════════════════
#  9  Roll the stack
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage "Deploy $Tag to $Project"

if ($DryRun) {
  Write-Info ('would: ' + (Get-RemoteComposeCommand $Tag 'pull --quiet'))
  Write-Info ('would: ' + (Get-RemoteComposeCommand $Tag 'up -d --remove-orphans'))
}
else {
  Invoke-Roll $Tag
  Invoke-Step -Exe 'ssh' -Arguments ($SshArgs + @('docker image prune -f')) -AllowFailure
  Write-Ok "stack $Project now running $Tag"
}

# ═══════════════════════════════════════════════════════════════════════════
# 10  Verify, or roll back
# ═══════════════════════════════════════════════════════════════════════════

Write-Stage 'Verify deployment'

if (Test-Health -TimeoutSeconds 120) {
  if (-not $DryRun) {
    Invoke-Step -Exe 'ssh' -Arguments ($SshArgs + @("echo $Tag > $REMOTE_DIR/.last-good-$Environment")) -AllowFailure
  }
  Write-Host ''
  Write-Host ('=' * 72) -ForegroundColor Green
  Write-Host "  Deployed $Tag to $Environment" -ForegroundColor Green
  Write-Host "  https://$ApiHost/health" -ForegroundColor Green
  Write-Host ('=' * 72) -ForegroundColor Green
  Write-Host ''
  exit 0
}

# Health never went green - surface the evidence, then restore.
Write-Host ''
Write-Warn2 "Deployment of $Tag is unhealthy. Last 200 log lines from the stack:"
Invoke-Step -Exe 'ssh' -Arguments ($SshArgs + @((Get-RemoteComposeCommand $Tag 'logs --tail 200'))) -AllowFailure

if ($PreviousTag -eq '') {
  Fail "No known-good tag to roll back to. $Environment is left running the failed $Tag - fix forward, or bring the stack down manually."
}

Write-Warn2 "Rolling back to $PreviousTag"
Invoke-Roll $PreviousTag

if (Test-Health -TimeoutSeconds 120) {
  Write-Host ''
  Write-Host "   Rolled back to $PreviousTag. $Environment is healthy again; $Tag was NOT deployed." -ForegroundColor Yellow
  Write-Warn2 'Note: stage 6 already applied migrations. If the failure was migration-related, that schema change is still live.'
  Write-Host ''
  exit 1
}

Fail "Rollback to $PreviousTag ALSO failed its health check. $Environment is DOWN - intervene on the host now."
