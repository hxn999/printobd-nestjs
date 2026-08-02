#!/usr/bin/env bash
#
# Poll a deployed stack's /health until it reports ok, or give up. This is the
# gate that decides whether a deploy stands or is rolled back, so it is
# deliberately strict: HTTP 200 alone is not enough, the body must say
# status == "ok", which src/health/health.controller.ts only returns when both
# the Neon database and the BullMQ Redis connection answered.
#
# Runs on the GitHub runner, not on the host: the API is reachable over public
# HTTPS, so this also proves DNS, Traefik and the certificate are working —
# things an on-host curl to localhost:3005 would never catch.
#
#   wait-health-url.sh <url> [timeout-seconds]
#
# Exit 0 = healthy. Exit 1 = never went green (last failure reason on stderr).

set -uo pipefail

URL="${1:?usage: wait-health-url.sh <url> [timeout-seconds]}"
TIMEOUT="${2:-120}"

deadline=$(( SECONDS + TIMEOUT ))
last="no attempt made" 
started=$SECONDS

while [ "$SECONDS" -lt "$deadline" ]; do
  # --fail-with-body is not available on every curl; capture the code by hand.
  body=$(curl -sS --max-time 10 -w '\n%{http_code}' "$URL" 2>/dev/null || true)
  code=$(tail -n1 <<<"$body")
  payload=$(sed '$d' <<<"$body")

  if [ "$code" = "200" ]; then
    status=$(jq -r '.status // empty' <<<"$payload" 2>/dev/null || true)
    if [ "$status" = "ok" ]; then
      echo "$URL -> ok in $(( SECONDS - started ))s (database + redis up)"
      exit 0
    fi
    last="HTTP 200 but status=${status:-<unparseable>}: $(head -c 300 <<<"$payload")"
  else
    last="HTTP ${code:-<no response>}"
  fi

  sleep 5
done

echo "health check never went green after ${TIMEOUT}s. Last result: $last" >&2
exit 1
