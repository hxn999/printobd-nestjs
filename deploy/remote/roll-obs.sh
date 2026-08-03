#!/usr/bin/env bash
#
# Host-side roll for the observability stack (Loki + Alloy + Grafana). Runs ON
# the EC2 instance, sent there by .github/workflows/observability.yml through
# AWS SSM.
#
#   roll-obs.sh
#
# Separate from roll.sh because this stack has no image tag, no health URL and
# no rollback point: it is deployed once and then only when its config changes,
# exactly like the Traefik edge. An app deploy must never restart it, or the
# logs of the deploy you are debugging go missing while you debug it.

set -euo pipefail

export PATH="$PATH:/snap/bin:/usr/local/bin"

REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/printobd}"
PROJECT="printobd-obs"

cd "$REMOTE_DIR"

# Loki keeps 7 days of chunks on the root volume (observability/loki-config.yaml).
# Rolling this stack onto a nearly full disk is how you find out the volume is
# too small at the worst possible moment, so check first.
avail_mb="$(df -Pm / | awk 'NR==2 {print $4}')"
echo "root volume: ${avail_mb} MB free"
if [ "$avail_mb" -lt 2048 ]; then
  echo "FATAL: less than 2 GB free on /. Grow the volume before adding Loki to it." >&2
  echo "       Current usage:" >&2
  df -h / >&2
  exit 1
fi
if [ "$avail_mb" -lt 4096 ]; then
  echo "WARNING: under 4 GB free on /. Loki's 7-day retention may not fit - watch df." >&2
fi

# Grafana's admin credentials come from /printobd/obs/ in Parameter Store, read
# by the instance role. '-' skips the NestJS env validator: these keys are
# Grafana's, not the app's.
VALIDATE_IMAGE=- bash "${REMOTE_DIR}/render-env.sh" obs apply

compose() {
  docker compose -p "$PROJECT" -f docker-compose.obs.yml "$@"
}

compose pull --quiet
compose up -d --remove-orphans

docker image prune -f >/dev/null 2>&1 || true

compose ps

echo
echo "Grafana is listening on 127.0.0.1:3000 - it is NOT reachable from the internet."
echo "Reach it with:  pwsh scripts/logs-tunnel.ps1"
