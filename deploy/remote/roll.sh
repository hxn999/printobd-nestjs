#!/usr/bin/env bash
#
# Host-side roll. Runs ON the EC2 instance, sent there by GitHub Actions through
# AWS SSM (see .github/actions/ssm-exec). Both deploy and rollback go through
# this one script so the two can never drift apart — the same invariant
# Get-RemoteComposeCommand keeps in deploy/deploy.ps1.
#
#   roll.sh <stack> <image-tag> <api-host> <dockerhub-user>
#
# It intentionally does NOT health-check: the API is reachable over public
# HTTPS, so the runner polls https://<api-host>/health itself and owns the
# rollback decision. This script's only job is to make the requested tag the
# running one, and to report what was running before.
#
# It contains no secrets and receives none. The stack's credentials live in
# /home/ubuntu/printobd/.env.<stack>, hand-maintained on the host and never
# shipped by the pipeline; the Docker Hub pull credential is the one-time
# `docker login` in ~/.docker/config.json.

set -euo pipefail

STACK="${1:?usage: roll.sh <stack> <image-tag> <api-host> <dockerhub-user>}"
IMAGE_TAG="${2:?missing image tag}"
API_HOST="${3:?missing api host}"
DOCKERHUB_USER="${4:?missing dockerhub user}"

REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/printobd}"
PROJECT="printobd-${STACK}"
LAST_GOOD_FILE="${REMOTE_DIR}/.last-good-${STACK}"

cd "$REMOTE_DIR"

# A missing env file is far clearer reported here than as a crash-loop two
# minutes later: every key in it is validated at boot by env.validation.ts.
if [ ! -f "${REMOTE_DIR}/.env.${STACK}" ]; then
  echo "FATAL: ${REMOTE_DIR}/.env.${STACK} does not exist on this host." >&2
  echo "Create it from .env.${STACK}.example - see docs/github-actions.md#environment-files." >&2
  exit 1
fi

# Reported back so the workflow knows what to restore if health never goes green.
PREVIOUS_TAG="$(cat "$LAST_GOOD_FILE" 2>/dev/null || true)"
echo "previous-tag=${PREVIOUS_TAG}"

compose() {
  STACK="$STACK" IMAGE_TAG="$IMAGE_TAG" API_HOST="$API_HOST" DOCKERHUB_USER="$DOCKERHUB_USER" \
    docker compose -p "$PROJECT" -f docker-compose.app.yml "$@"
}

echo "rolling ${PROJECT} to ${DOCKERHUB_USER}/printo:${IMAGE_TAG}"
compose pull --quiet
compose up -d --remove-orphans

# Best-effort: an 8 GB root volume fills up after a few dozen deploys otherwise.
docker image prune -f >/dev/null 2>&1 || true

compose ps
echo "rolled ${PROJECT} to ${IMAGE_TAG}"
