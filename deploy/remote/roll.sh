#!/usr/bin/env bash
#
# Host-side roll. Runs ON the EC2 instance, sent there by GitHub Actions through
# AWS SSM (see .github/actions/ssm-exec). Both deploy and rollback go through
# this one script so the two can never drift apart — the same invariant
# Get-RemoteComposeCommand keeps in deploy/deploy.ps1.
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
# It contains no secrets and receives none. The stack's credentials are rendered
# into /home/ubuntu/printobd/.env.<stack> by render-env.sh, which reads AWS
# Parameter Store using the *instance* role — so no value ever passes through
# GitHub Actions or an SSM command payload. The Docker Hub pull credential is
# the one-time `docker login` in ~/.docker/config.json.

set -euo pipefail

export PATH="$PATH:/snap/bin:/usr/local/bin"

STACK="${1:?usage: roll.sh <stack> <image-tag> <api-host> <dockerhub-user>}"
IMAGE_TAG="${2:?missing image tag}"
API_HOST="${3:?missing api host}"
DOCKERHUB_USER="${4:?missing dockerhub user}"

REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/printobd}"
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

# The env file is rebuilt from Parameter Store on EVERY roll, so the host and
# the console can never silently diverge and a rebuilt instance needs no
# hand-placed file. A bad parameter fails the validator inside render-env.sh,
# which exits non-zero here — before anything is restarted — and the workflow
# takes it from there.
if ! VALIDATE_IMAGE="$API_IMAGE" bash "${REMOTE_DIR}/render-env.sh" "$STACK" apply; then
  echo "FATAL: could not render ${REMOTE_DIR}/.env.${STACK} from Parameter Store." >&2
  echo "See docs/parameter-store.md." >&2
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

# Best-effort: an 8 GB root volume fills up after a few dozen deploys otherwise.
docker image prune -f >/dev/null 2>&1 || true

compose ps
echo "rolled ${PROJECT} to ${IMAGE_TAG}"
