#!/usr/bin/env bash
#
# Render /home/ubuntu/printobd/.env.<stack> from AWS Systems Manager Parameter
# Store. Runs ON the EC2 instance, sent there by GitHub Actions through SSM
# (see .github/actions/ssm-exec).
#
#   render-env.sh <stack> [diff-only|apply]
#
# Environment:
#   REMOTE_DIR      where the env files live      (default /home/ubuntu/printobd)
#   VALIDATE_IMAGE  image to run the boot-time env validator in, before anything
#                   is restarted. Blank = auto-detect from the running api
#                   container; "-" = skip validation (used for the obs stack,
#                   which has no NestJS image).
#
# ── Why the fetch happens HERE and not on the GitHub runner ───────────────────
# SSM command parameters and their output are readable in the console, the CLI
# history and CloudTrail for 30 days (see .github/actions/ssm-exec/action.yml).
# So the runner is only ever allowed to say "render your env"; the values are
# read by the *instance role*, decrypted on the box, and written to a 0600 file.
# Nothing this script prints contains a parameter value — the diff is key names
# only, deliberately.
#
# Parameters are one-per-key under /printobd/<stack>/<KEY>, so each key has its
# own version history in the console and can be rolled back individually.

set -euo pipefail

# The awscli v2 static install location, called by absolute path throughout.
# Nothing here resolves `aws` through PATH - see the install block below.
AWS_BIN=/usr/local/bin/aws

STACK="${1:?usage: render-env.sh <stack> [diff-only|apply]}"
MODE="${2:-apply}"

case "$STACK" in
  dev | prod | obs) ;;
  *)
    echo "FATAL: unknown stack '${STACK}' (expected dev, prod or obs)" >&2
    exit 1
    ;;
esac

case "$MODE" in
  diff-only | apply) ;;
  *)
    echo "FATAL: unknown mode '${MODE}' (expected diff-only or apply)" >&2
    exit 1
    ;;
esac

REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/printobd}"
VALIDATE_IMAGE="${VALIDATE_IMAGE:-}"
PARAM_PREFIX="/printobd/${STACK}"
ENV_FILE="${REMOTE_DIR}/.env.${STACK}"
NEW_FILE="${ENV_FILE}.new"
BAK_FILE="${ENV_FILE}.bak"

# Every file this script touches holds credentials.
umask 077
mkdir -p "$REMOTE_DIR"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

# ── The AWS CLI is not on a stock Ubuntu AMI ──────────────────────────────────
# Installed here rather than in the workflow so a rebuilt host self-heals on the
# first deploy instead of failing with "aws: command not found".
#
# Always the official curl+unzip installer, never `snap install aws-cli`: a
# snap mounted by one process tree (e.g. an interactive SSH session) is not
# guaranteed visible to another (the long-running amazon-ssm-agent service),
# since each was cloned from a different mount namespace - `sudo which aws`
# can find /snap/bin/aws via secure_path while it's still unusable from
# anything the SSM agent spawns. Confirmed on this host: a manual `snap
# install aws-cli` was visible to an SSH session but not to this script,
# while a snap installed BY this script (same process tree as its own later
# use of it) worked fine. The static binary from awscliv2.zip under
# /usr/local/bin has no mount to propagate, so it has no such gap.
#
# Neither `command -v aws` NOR `aws --version` is a sufficient test, and both
# have now failed here in turn:
#
#   command -v aws  - /snap/bin/aws is an ordinary wrapper script that stays on
#                     disk, and stays resolvable, even when the squashfs it
#                     execs into is not mounted in this namespace.
#   aws --version   - the same wrapper can answer --version perfectly well
#                     while every real API call yields nothing on stdout, so
#                     the probe passes and the install below never runs.
#
# So do not probe for "some working aws" at all. Test for THE binary we want,
# by path, and call it by path everywhere below. PATH never enters into it.
if [ ! -x "$AWS_BIN" ]; then
  echo "no ${AWS_BIN} - installing awscliv2"
  apt-get update -qq
  apt-get install -y -qq unzip curl
  curl -sSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "${WORK_DIR}/awscliv2.zip"
  unzip -q "${WORK_DIR}/awscliv2.zip" -d "$WORK_DIR"
  "${WORK_DIR}/aws/install" --update
  [ -x "$AWS_BIN" ] || { echo "FATAL: aws CLI install did not produce ${AWS_BIN}" >&2; exit 1; }
fi
echo "using ${AWS_BIN} ($("$AWS_BIN" --version 2>&1))"

# The CLI cannot always infer the region from the instance profile alone, and a
# missing region fails with an opaque "You must specify a region".
if [ -z "${AWS_DEFAULT_REGION:-}" ]; then
  imds_token="$(curl -sS -m 5 -X PUT "http://169.254.169.254/latest/api/token" \
    -H "X-aws-ec2-metadata-token-ttl-seconds: 60" || true)"
  AWS_DEFAULT_REGION="$(curl -sS -m 5 -H "X-aws-ec2-metadata-token: ${imds_token}" \
    "http://169.254.169.254/latest/meta-data/placement/region" || true)"
  export AWS_DEFAULT_REGION
fi
[ -n "${AWS_DEFAULT_REGION:-}" ] || { echo "FATAL: could not determine the AWS region" >&2; exit 1; }

# ── Fetch ─────────────────────────────────────────────────────────────────────
echo "reading ${PARAM_PREFIX}/ from Parameter Store (${AWS_DEFAULT_REGION})"
if ! "$AWS_BIN" ssm get-parameters-by-path \
  --path "${PARAM_PREFIX}/" \
  --recursive \
  --with-decryption \
  --output json >"${WORK_DIR}/params.json" 2>"${WORK_DIR}/aws.err"; then
  echo "FATAL: could not read ${PARAM_PREFIX}/ - does the instance role have" >&2
  echo "       ssm:GetParametersByPath and kms:Decrypt? See docs/parameter-store.md." >&2
  cat "${WORK_DIR}/aws.err" >&2
  exit 1
fi

# The exit code alone has proven not to be enough here twice, and every time we
# have been left guessing what was actually in params.json. So say so, always.
# Byte count only - the file holds decrypted secrets and this goes to the
# Actions log, so its CONTENT must never be echoed.
echo "fetched $(wc -c <"${WORK_DIR}/params.json" | tr -d ' ') bytes of JSON"
if [ -s "${WORK_DIR}/aws.err" ]; then
  echo "----- aws stderr (exit was 0) -----" >&2
  cat "${WORK_DIR}/aws.err" >&2
  echo "-----------------------------------" >&2
fi

# Belt and braces: the CLI has been seen to exit 0 with empty stdout (see the
# snap-vs-curl comment above). Fail with a clear message here instead of a
# Python traceback out of render.py.
if [ ! -s "${WORK_DIR}/params.json" ]; then
  echo "FATAL: ${AWS_BIN} ssm get-parameters-by-path returned no output for" >&2
  echo "       ${PARAM_PREFIX}/ even though it exited 0. Re-run the workflow;" >&2
  echo "       if it persists, check IAM permissions on the instance role." >&2
  cat "${WORK_DIR}/aws.err" >&2
  exit 1
fi

# python3 rather than jq: it ships on the Ubuntu AMI, jq does not, and it can
# enforce the value rules below in the same pass.
cat >"${WORK_DIR}/render.py" <<'PYTHON'
import json
import re
import sys

params_path, out_path, prefix = sys.argv[1], sys.argv[2], sys.argv[3]

with open(params_path, encoding="utf-8") as fh:
    parameters = json.load(fh).get("Parameters", [])

KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
rendered, problems = {}, []

for param in parameters:
    key = param["Name"].rsplit("/", 1)[-1]
    value = param.get("Value", "")
    if not KEY_RE.match(key):
        problems.append(f"{param['Name']}: '{key}' is not a valid env var name")
        continue
    # docker compose's env_file parser is line-based: a newline in a value
    # silently truncates the variable and turns the remainder into garbage keys.
    if "\n" in value or "\r" in value:
        problems.append(f"{key}: value contains a newline, which env_file cannot represent")
        continue
    if key in rendered:
        problems.append(f"{key}: defined more than once under {prefix}/")
        continue
    rendered[key] = value

if problems:
    sys.stderr.write("FATAL: bad parameters under %s/\n" % prefix)
    for problem in problems:
        sys.stderr.write("  - %s\n" % problem)
    sys.exit(1)

if not rendered:
    sys.stderr.write(
        "FATAL: no parameters found under %s/ - seed them first "
        "(scripts/seed-parameters.ps1)\n" % prefix
    )
    sys.exit(1)

with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
    fh.write("# Rendered from AWS Parameter Store %s/ - DO NOT EDIT BY HAND.\n" % prefix)
    fh.write("# Change a value in the console, then run the apply-env workflow.\n")
    # Values are written verbatim and UNQUOTED. compose v2 strips surrounding
    # quotes from env_file values, so a stored `"Printo <a@b>"` would reach the
    # container with the quotes gone anyway - and a stored `Printo <a@b>` that
    # someone hand-quoted here would arrive with literal quotes. See commit
    # df168bb, which is exactly this bug.
    for key in sorted(rendered):
        fh.write("%s=%s\n" % (key, rendered[key]))

sys.stderr.write("rendered %d keys\n" % len(rendered))
PYTHON

python3 "${WORK_DIR}/render.py" "${WORK_DIR}/params.json" "$NEW_FILE" "$PARAM_PREFIX"
chmod 600 "$NEW_FILE"

# ── Redacted diff ─────────────────────────────────────────────────────────────
# This output travels back through SSM into the Actions log, so it names keys
# and never values.
cat >"${WORK_DIR}/diff.py" <<'PYTHON'
import os
import sys

def load(path):
    values = {}
    if not os.path.exists(path):
        return values
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            values[key.strip()] = value
    return values

current, incoming = load(sys.argv[1]), load(sys.argv[2])

added = sorted(set(incoming) - set(current))
removed = sorted(set(current) - set(incoming))
changed = sorted(k for k in set(current) & set(incoming) if current[k] != incoming[k])

for key in added:
    print("  + %s added" % key)
for key in changed:
    print("  ~ %s changed" % key)
for key in removed:
    print("  - %s removed" % key)

print("::CHANGES=%d" % (len(added) + len(changed) + len(removed)))
PYTHON

echo "----- env diff (key names only) -----"
diff_output="$(python3 "${WORK_DIR}/diff.py" "$ENV_FILE" "$NEW_FILE")"
change_count="$(printf '%s\n' "$diff_output" | sed -n 's/^::CHANGES=//p')"
printf '%s\n' "$diff_output" | grep -v '^::CHANGES=' || true
echo "------------------------------------"

if [ "$change_count" -eq 0 ]; then
  echo "unchanged: ${ENV_FILE} already matches ${PARAM_PREFIX}/"
  rm -f "$NEW_FILE"
  echo "env-changed=false"
  exit 0
fi

echo "env-changed=true"

# ── Pre-flight against the app's own validator ────────────────────────────────
# src/config/env.validation.ts is the single source of truth for what a valid
# env looks like. Running it here means a bad parameter fails BEFORE the running
# containers are touched, instead of after, as a crash-loop and a rollback.
if [ "$VALIDATE_IMAGE" != "-" ]; then
  if [ -z "$VALIDATE_IMAGE" ]; then
    VALIDATE_IMAGE="$(docker inspect -f '{{.Config.Image}}' "printo-${STACK}" 2>/dev/null || true)"
  fi
  if [ -z "$VALIDATE_IMAGE" ]; then
    echo "WARNING: no api image found for ${STACK}; skipping the env pre-flight check" >&2
  else
    echo "validating the new env against ${VALIDATE_IMAGE}"
    if ! docker run --rm --env-file "$NEW_FILE" --network none \
      --entrypoint node "$VALIDATE_IMAGE" \
      -e "require('/app/dist/src/config/env.validation').validateEnv(process.env); console.log('env ok')"; then
      echo "FATAL: the rendered env fails src/config/env.validation.ts." >&2
      echo "       ${ENV_FILE} was NOT replaced and nothing was restarted." >&2
      echo "       Fix the parameter under ${PARAM_PREFIX}/ and run this again." >&2
      rm -f "$NEW_FILE"
      exit 1
    fi
  fi
fi

if [ "$MODE" = "diff-only" ]; then
  echo "diff-only: ${ENV_FILE} left untouched"
  rm -f "$NEW_FILE"
  exit 0
fi

# ── Apply ─────────────────────────────────────────────────────────────────────
# The backup is what the workflow restores if the health check goes red after
# the restart.
if [ -f "$ENV_FILE" ]; then
  cp -p "$ENV_FILE" "$BAK_FILE"
  echo "backed up the previous env to ${BAK_FILE}"
fi

mv "$NEW_FILE" "$ENV_FILE"
chmod 600 "$ENV_FILE"
echo "wrote ${ENV_FILE}"
