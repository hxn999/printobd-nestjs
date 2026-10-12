#!/usr/bin/env bash
#
# Host-side roll. Runs ON the VPS, sent there by GitHub Actions over SSH (see
# .github/actions/ssh-exec). Both deploy and rollback go through this one script
# so the two can never drift apart — the same invariant
# Get-RemoteComposeCommand keeps in deploy/deploy.ps1.
#
# AWS (retired 2026-10-12, VPS migration): this used to run on an EC2 instance,
# delivered through AWS SSM, with the env read from Parameter Store.
#
#   roll.sh <stack> <image-tag> <api-host> <dockerhub-user>
#
# Environment:
#   FORCE_RECREATE=true   recreate every container even when its image and
#                         config are unchanged. Set by the apply-env workflow:
#                         an env-file change alone does not always make compose
#                         recreate a container, and REDIS_PASSWORD in particular
#                         only reaches redis via a fresh container.
#
# It intentionally does NOT health-check: the API is reachable over public
# HTTPS, so the runner polls https://<api-host>/health itself and owns the
# rollback decision. This script's only job is to make the requested tag the
# running one, and to report what was running before.
#
# It contains no secrets and receives none on its command line. The stack's
# credentials are rendered into /home/deployer/printobd/.env.<stack> by
# render-env.sh from .env.<stack>.incoming, which the workflow ships over SSH
# stdin from the Environment's ENV_FILE secret just before calling this. The
# Docker Hub pull credential is the `docker login` the workflow performs the
# same way; it lives in ~/.docker/config.json.

set -euo pipefail

export PATH="$PATH:/snap/bin:/usr/local/bin"

STACK="${1:?usage: roll.sh <stack> <image-tag> <api-host> <dockerhub-user>}"
IMAGE_TAG="${2:?missing image tag}"
API_HOST="${3:?missing api host}"
DOCKERHUB_USER="${4:?missing dockerhub user}"

REMOTE_DIR="${REMOTE_DIR:-/home/deployer/printobd}"
PROJECT="printobd-${STACK}"
LAST_GOOD_FILE="${REMOTE_DIR}/.last-good-${STACK}"
API_IMAGE="${DOCKERHUB_USER}/printo:${IMAGE_TAG}"

cd "$REMOTE_DIR"

# Reported back so the workflow knows what to restore if health never goes green.
PREVIOUS_TAG="$(cat "$LAST_GOOD_FILE" 2>/dev/null || true)"
echo "previous-tag=${PREVIOUS_TAG}"

# Pulled before the env is rendered so render-env.sh can run this exact image's
# copy of src/config/env.validation.ts over the new values. compose pull below
# then finds it already cached.
echo "pulling ${API_IMAGE}"
docker pull --quiet "$API_IMAGE"

# The env file is rebuilt from the shipped candidate on every deploy, so the
# host and the ENV_FILE secret can never silently diverge and a rebuilt VPS
# needs no hand-placed file. A bad value fails the validator inside
# render-env.sh, which exits non-zero here — before anything is restarted — and
# the workflow takes it from there. With no candidate (the auto-rollback, or a
# manual run on the box) render-env.sh keeps the existing file and returns 0.
if ! VALIDATE_IMAGE="$API_IMAGE" bash "${REMOTE_DIR}/render-env.sh" "$STACK" apply; then
  echo "FATAL: could not render ${REMOTE_DIR}/.env.${STACK} from the shipped env file." >&2
  echo "See docs/vps-deployment.md." >&2
  exit 1
fi

compose() {
  STACK="$STACK" IMAGE_TAG="$IMAGE_TAG" API_HOST="$API_HOST" DOCKERHUB_USER="$DOCKERHUB_USER" \
    docker compose -p "$PROJECT" -f docker-compose.app.yml "$@"
}

echo "rolling ${PROJECT} to ${API_IMAGE}"
compose pull --quiet

if [ "${FORCE_RECREATE:-false}" = "true" ]; then
  compose up -d --remove-orphans --force-recreate
else
  compose up -d --remove-orphans
fi

# Best-effort: superseded image layers otherwise pile up one deploy at a time.
docker image prune -f >/dev/null 2>&1 || true

compose ps
echo "rolled ${PROJECT} to ${IMAGE_TAG}"
