#!/usr/bin/env bash
#
# Poll a container's Docker healthcheck, failing fast — with logs — if the
# container exits first. The PowerShell original is Wait-ContainerHealthy in
# deploy/deploy.ps1; a container that exits during startup is almost always a
# failed env validation, and the logs say exactly which key.
#
#   wait-healthy.sh <container-name> [timeout-seconds]

set -euo pipefail

CONTAINER="${1:?usage: wait-healthy.sh <container> [timeout-seconds]}"
TIMEOUT="${2:-120}"

deadline=$(( SECONDS + TIMEOUT ))

while [ "$SECONDS" -lt "$deadline" ]; do
  # The container may not exist yet on the first poll.
  running=$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo unknown)
  if [ "$running" = "false" ]; then
    echo "::error title=Container::$CONTAINER exited during startup"
    docker logs --tail 120 "$CONTAINER" 2>&1 || true
    exit 1
  fi

  health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER" 2>/dev/null || true)
  if [ "$health" = "healthy" ]; then
    echo "$CONTAINER is healthy"
    exit 0
  fi

  sleep 3
done

echo "::error title=Container::$CONTAINER never became healthy within ${TIMEOUT}s"
docker logs --tail 120 "$CONTAINER" 2>&1 || true
exit 1
