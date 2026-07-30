# Copy to deploy.config.ps1 (gitignored) and fill in.
#
#   Copy-Item deploy.config.example.ps1 deploy.config.ps1
#
# deploy.ps1 dot-sources this file. It holds the credentials and endpoints that
# must never be committed. The per-environment .env files live on the EC2 host,
# not here — the only database URLs below are the *unpooled* Neon strings used
# to run migrations from this PC.

# ── Docker Hub ────────────────────────────────────────────────────────────────
$DOCKERHUB_USER  = 'hxn101'
# Access token, not your password: hub.docker.com → Account Settings →
# Personal access tokens → Read & Write.
$DOCKERHUB_TOKEN = ''

# ── EC2 host (one instance runs both stacks) ──────────────────────────────────
$EC2_HOST   = 'api.printobd.com'
$EC2_USER   = 'ubuntu'
$SSH_KEY    = "$HOME\.ssh\printobd-ec2.pem"
# Where docker-compose.app.yml, docker-compose.edge.yml and the hand-maintained
# .env.dev / .env.prod live on the host.
$REMOTE_DIR = '/home/ubuntu/printobd'

# ── Gates ─────────────────────────────────────────────────────────────────────
# The repo currently has ~720 pre-existing ESLint errors, so lint runs
# report-only. Once `npm run lint` has cleared the backlog, flip this to $true
# to make lint block a deploy the same way typecheck and unit tests already do.
$STRICT_LINT = $false

# `npm audit --audit-level=high` currently reports 50+ advisories, almost all
# transitive through @nestjs/cli, prisma and the swc toolchain. It runs
# report-only until that backlog is cleared (`npm audit fix`); flip this to
# $true then, so a newly introduced high-severity dependency blocks a deploy.
$STRICT_AUDIT = $false

# ── Per-environment settings ──────────────────────────────────────────────────
# API_HOST    → the Traefik Host() rule and the URL the deploy health-checks.
# DIRECT_URL  → Neon UNPOOLED connection string. `prisma migrate deploy` must
#               not go through the pooler, so this differs from the
#               DATABASE_URL in the host's .env.* (no `-pooler` in the host).
$ENVIRONMENTS = @{
  dev  = @{
    API_HOST   = 'dev-api.printobd.com'
    DIRECT_URL = 'postgresql://USER:PASSWORD@ep-xxxx.REGION.aws.neon.tech/printobd_dev?sslmode=require'
  }
  prod = @{
    API_HOST   = 'api.printobd.com'
    DIRECT_URL = 'postgresql://USER:PASSWORD@ep-xxxx.REGION.aws.neon.tech/printobd?sslmode=require'
  }
}
