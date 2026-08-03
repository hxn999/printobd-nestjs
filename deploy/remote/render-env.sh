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
#   DEBUG           1 = also turn on `set -x`. Off by default only because the
#                   trace is noisy, not because it is unsafe: no parameter value
#                   is ever held in a shell variable here (they go
#                   file -> python -> file), so xtrace cannot expand one.
#
# ── Why the fetch happens HERE and not on the GitHub runner ───────────────────
# SSM command parameters and their output are readable in the console, the CLI
# history and CloudTrail for 30 days (see .github/actions/ssm-exec/action.yml).
# So the runner is only ever allowed to say "render your env"; the values are
# read by the *instance role*, decrypted on the box, and written to a 0600 file.
#
# ── The one rule for everything this script prints ────────────────────────────
# It is deliberately LOUD, because it runs somewhere nobody can attach a shell
# to mid-failure and every diagnosis so far has been an inference from too
# little output. Key names, byte counts, versions, timestamps, IAM identities
# and file modes are all fair game and all get printed.
#
# A parameter VALUE is never printed. Not truncated, not partially masked, not
# "just this once for debugging". If you add a diagnostic here, it prints
# something ABOUT a value - its length, its type - and never the value itself.
#
# Parameters are one-per-key under /printobd/<stack>/<KEY>, so each key has its
# own version history in the console and can be rolled back individually.

set -Eeuo pipefail

[ "${DEBUG:-0}" = "1" ] && set -x

# ── Logging ───────────────────────────────────────────────────────────────────
# Timestamps because SSM interleaves stdout and stderr in the console with no
# ordering guarantee, and "which of these two happened first" has mattered.
_ts() { date -u '+%H:%M:%S'; }
log()     { echo "[$(_ts)] $*"; }
warn()    { echo "[$(_ts)] WARN  $*" >&2; }
section() { echo; echo "[$(_ts)] ═══ $* ═══"; }
die()     { echo "[$(_ts)] FATAL $*" >&2; exit 1; }

# Where did it blow up, and on what. With `set -e` and no ERR trap, a failing
# command anywhere in here exits silently with a bare status code, which is how
# earlier rounds of this bug produced a Python traceback and no context.
trap 'rc=$?; echo "[$(_ts)] FATAL line ${LINENO}: \`${BASH_COMMAND}\` exited ${rc}" >&2' ERR

# The awscli v2 static install location, called by absolute path throughout.
# Nothing here resolves `aws` through PATH - see the install block below.
AWS_BIN=/usr/local/bin/aws

STACK="${1:?usage: render-env.sh <stack> [diff-only|apply]}"
MODE="${2:-apply}"

case "$STACK" in
  dev | prod | obs) ;;
  *) die "unknown stack '${STACK}' (expected dev, prod or obs)" ;;
esac

case "$MODE" in
  diff-only | apply) ;;
  *) die "unknown mode '${MODE}' (expected diff-only or apply)" ;;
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

# ── Where am I, and as whom ───────────────────────────────────────────────────
# All of this was guessed at during the snap diagnosis. Print it instead.
section "context"
log "script     render-env.sh ${STACK} ${MODE}"
log "host       $(hostname 2>/dev/null || echo '?')  $(uname -srm 2>/dev/null || echo '?')"
log "user       $(id -un 2>/dev/null || echo '?') ($(id -u 2>/dev/null || echo '?'))  home=${HOME:-<unset>}"
log "shell      ${BASH_VERSION:-<not bash>}  pid=$$  ppid=${PPID}"
log "cwd        $(pwd)"
log "workdir    ${WORK_DIR}"
log "remote_dir ${REMOTE_DIR}"
log "env_file   ${ENV_FILE}"
log "PATH       ${PATH}"
# The mount namespace ID is THE number that distinguishes an SSM-agent process
# tree from an SSH session, which is the entire snap failure mode.
log "mount ns   $(readlink /proc/self/ns/mnt 2>/dev/null || echo '?')"
log "python3    $(command -v python3 2>/dev/null || echo '<missing>') $(python3 -V 2>&1 || true)"
log "docker     $(docker --version 2>&1 | head -1 || echo '<missing>')"
log "disk       $(df -Ph "$REMOTE_DIR" 2>/dev/null | awk 'NR==2 {print $4" free of "$2}' || echo '?')"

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
section "aws cli"
log "candidates on this host:"
for candidate in /usr/local/bin/aws /usr/bin/aws /snap/bin/aws; do
  if [ -e "$candidate" ]; then
    log "  $(ls -ld "$candidate" 2>&1)"
  else
    log "  ${candidate} - absent"
  fi
done
log "PATH would resolve 'aws' to: $(command -v aws 2>/dev/null || echo '<nothing>')"

if [ ! -x "$AWS_BIN" ]; then
  log "no ${AWS_BIN} - installing awscliv2"
  apt-get update -qq
  apt-get install -y -qq unzip curl
  curl -sSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "${WORK_DIR}/awscliv2.zip"
  log "downloaded $(wc -c <"${WORK_DIR}/awscliv2.zip" | tr -d ' ') bytes of awscliv2.zip"
  unzip -q "${WORK_DIR}/awscliv2.zip" -d "$WORK_DIR"
  "${WORK_DIR}/aws/install" --update
  [ -x "$AWS_BIN" ] || die "aws CLI install did not produce ${AWS_BIN}"
  log "installed"
fi
log "using      ${AWS_BIN}"
log "version    $("$AWS_BIN" --version 2>&1)"

# The CLI cannot always infer the region from the instance profile alone, and a
# missing region fails with an opaque "You must specify a region".
if [ -z "${AWS_DEFAULT_REGION:-}" ]; then
  log "AWS_DEFAULT_REGION unset - asking IMDSv2"
  imds_token="$(curl -sS -m 5 -X PUT "http://169.254.169.254/latest/api/token" \
    -H "X-aws-ec2-metadata-token-ttl-seconds: 60" || true)"
  [ -n "$imds_token" ] || warn "IMDSv2 token request returned nothing (hop limit? IMDS disabled?)"
  AWS_DEFAULT_REGION="$(curl -sS -m 5 -H "X-aws-ec2-metadata-token: ${imds_token}" \
    "http://169.254.169.254/latest/meta-data/placement/region" || true)"
  export AWS_DEFAULT_REGION
  log "region from IMDS: ${AWS_DEFAULT_REGION:-<none>}"
else
  log "region from environment: ${AWS_DEFAULT_REGION}"
fi
[ -n "${AWS_DEFAULT_REGION:-}" ] || die "could not determine the AWS region"

# Which role is doing the reading. When this fails on permissions, this line is
# the one you need in order to fix the policy - without it "AccessDenied" does
# not say WHO was denied.
section "identity"
if caller_id="$("$AWS_BIN" sts get-caller-identity --output json 2>"${WORK_DIR}/sts.err")"; then
  log "$(printf '%s' "$caller_id" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("arn     %s" % d.get("Arn","?"))')"
  log "$(printf '%s' "$caller_id" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("account %s" % d.get("Account","?"))')"
else
  warn "sts get-caller-identity failed - the instance profile may be missing entirely"
  cat "${WORK_DIR}/sts.err" >&2 || true
fi

# ── Fetch ─────────────────────────────────────────────────────────────────────
section "fetch ${PARAM_PREFIX}/"
log "region ${AWS_DEFAULT_REGION}, recursive, with-decryption"
fetch_rc=0
"$AWS_BIN" ssm get-parameters-by-path \
  --path "${PARAM_PREFIX}/" \
  --recursive \
  --with-decryption \
  --output json >"${WORK_DIR}/params.json" 2>"${WORK_DIR}/aws.err" || fetch_rc=$?

log "exit code  ${fetch_rc}"
log "stdout     $(wc -c <"${WORK_DIR}/params.json" | tr -d ' ') bytes"
log "stderr     $(wc -c <"${WORK_DIR}/aws.err" | tr -d ' ') bytes"
if [ -s "${WORK_DIR}/aws.err" ]; then
  echo "----- aws stderr -----" >&2
  cat "${WORK_DIR}/aws.err" >&2
  echo "----------------------" >&2
fi

if [ "$fetch_rc" -ne 0 ]; then
  die "could not read ${PARAM_PREFIX}/ - does the instance role (see the identity
      section above) have ssm:GetParametersByPath and kms:Decrypt on it?
      See docs/parameter-store.md."
fi

# The exit code alone has proven not to be enough here twice.
if [ ! -s "${WORK_DIR}/params.json" ]; then
  die "get-parameters-by-path returned NO output for ${PARAM_PREFIX}/ despite
      exiting 0. That is the broken-CLI signature, not an IAM problem: check
      the 'aws cli' section above for which binary actually ran."
fi

# Not the content - just enough shape to tell "valid JSON, zero parameters"
# from "valid JSON, wrong shape" from "not JSON at all", which are three very
# different bugs that all used to surface as one JSONDecodeError.
log "first byte '$(head -c 1 "${WORK_DIR}/params.json")'  (expect '{')"

# ── Inventory ─────────────────────────────────────────────────────────────────
# One line per parameter: name, type, version, when it changed, and how long
# the value is. The LENGTH is here because a silently truncated or
# accidentally-empty secret is otherwise invisible until the app crash-loops.
section "parameters found"
python3 - "${WORK_DIR}/params.json" <<'PYTHON'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as fh:
    doc = json.load(fh)

params = doc.get("Parameters", [])
print("  %-34s %-12s %4s %8s  %s" % ("NAME", "TYPE", "VER", "BYTES", "LAST MODIFIED"))
for p in sorted(params, key=lambda x: x.get("Name", "")):
    modified = str(p.get("LastModifiedDate", "?"))[:19]
    print("  %-34s %-12s %4s %8d  %s" % (
        p.get("Name", "?"),
        p.get("Type", "?"),
        p.get("Version", "?"),
        len(p.get("Value", "")),
        modified,
    ))
print("  %d parameter(s); NextToken=%s" % (len(params), doc.get("NextToken", "none")))
PYTHON

# get-parameters-by-path pages at 10 results. If a NextToken ever shows up
# above, the render below is silently working from a partial env - which would
# look exactly like "someone deleted half my parameters".
if python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("NextToken") else 1)' \
     "${WORK_DIR}/params.json" 2>/dev/null; then
  die "the response was PAGINATED (NextToken present) - this script would only
      render the first page. Add --no-paginate handling before trusting it."
fi

# python3 rather than jq: it ships on the Ubuntu AMI, jq does not, and it can
# enforce the value rules below in the same pass.
section "render"
cat >"${WORK_DIR}/render.py" <<'PYTHON'
import json
import re
import sys

params_path, out_path, prefix = sys.argv[1], sys.argv[2], sys.argv[3]

try:
    with open(params_path, encoding="utf-8") as fh:
        doc = json.load(fh)
except ValueError as exc:
    # The failure that started all of this. Say what was actually in the file
    # rather than letting a bare JSONDecodeError stand as the whole report.
    with open(params_path, "rb") as fh:
        raw = fh.read()
    sys.stderr.write("FATAL: %s is not valid JSON: %s\n" % (params_path, exc))
    sys.stderr.write("       %d bytes, starts with %r\n" % (len(raw), raw[:40]))
    sys.exit(1)

parameters = doc.get("Parameters", [])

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
    # Cheap tripwires for the mistakes that are invisible in the console.
    if value != value.strip():
        sys.stderr.write("  NOTE %s has leading/trailing whitespace (%d bytes)\n"
                         % (key, len(value)))
    if (value.startswith('"') and value.endswith('"')) or \
       (value.startswith("'") and value.endswith("'")):
        sys.stderr.write("  NOTE %s looks hand-quoted; compose will NOT strip these "
                         "quotes from a Parameter Store value (see df168bb)\n" % key)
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

sys.stderr.write("rendered %d keys into %s\n" % (len(rendered), out_path))
PYTHON

python3 "${WORK_DIR}/render.py" "${WORK_DIR}/params.json" "$NEW_FILE" "$PARAM_PREFIX"
chmod 600 "$NEW_FILE"
log "candidate  $(ls -l "$NEW_FILE" | awk '{print $1, $5" bytes"}')"

# ── Redacted diff ─────────────────────────────────────────────────────────────
# This output travels back through SSM into the Actions log, so it names keys
# and never values.
section "diff against ${ENV_FILE}"
if [ -f "$ENV_FILE" ]; then
  log "current    $(ls -l "$ENV_FILE" | awk '{print $1, $5" bytes,", $6, $7, $8}')"
else
  log "current    ${ENV_FILE} does not exist yet - every key will read as added"
fi

cat >"${WORK_DIR}/diff.py" <<'PYTHON'
import os
import sys

def load(path):
    values = {}
    if not os.path.exists(path):
        return values
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            # Strip the line ending ONLY. A .strip() here would discard
            # trailing whitespace that is part of the value, making a key that
            # differs from Parameter Store by exactly that whitespace compare
            # equal and report as unchanged - and making the byte counts below
            # disagree with the ones in the inventory section.
            line = line.rstrip("\r\n")
            if not line.strip() or line.lstrip().startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            values[key.strip()] = value
    return values

current, incoming = load(sys.argv[1]), load(sys.argv[2])

added = sorted(set(incoming) - set(current))
removed = sorted(set(current) - set(incoming))
changed = sorted(k for k in set(current) & set(incoming) if current[k] != incoming[k])
same = sorted(k for k in set(current) & set(incoming) if current[k] == incoming[k])

for key in added:
    print("  + %s added (%d bytes)" % (key, len(incoming[key])))
for key in changed:
    # Lengths, not values: enough to spot "my secret became the empty string"
    # or "this got truncated" without disclosing either version of it.
    print("  ~ %s changed (%d -> %d bytes)" % (key, len(current[key]), len(incoming[key])))
for key in removed:
    print("  - %s removed" % key)
print("  = %d key(s) unchanged" % len(same))

print("::CHANGES=%d" % (len(added) + len(changed) + len(removed)))
PYTHON

diff_output="$(python3 "${WORK_DIR}/diff.py" "$ENV_FILE" "$NEW_FILE")"
change_count="$(printf '%s\n' "$diff_output" | sed -n 's/^::CHANGES=//p')"
printf '%s\n' "$diff_output" | grep -v '^::CHANGES=' || true
log "${change_count} change(s)"

if [ "$change_count" -eq 0 ]; then
  log "unchanged: ${ENV_FILE} already matches ${PARAM_PREFIX}/"
  rm -f "$NEW_FILE"
  echo "env-changed=false"
  exit 0
fi

echo "env-changed=true"

# ── Pre-flight against the app's own validator ────────────────────────────────
# src/config/env.validation.ts is the single source of truth for what a valid
# env looks like. Running it here means a bad parameter fails BEFORE the running
# containers are touched, instead of after, as a crash-loop and a rollback.
section "pre-flight validation"
if [ "$VALIDATE_IMAGE" = "-" ]; then
  log "skipped (VALIDATE_IMAGE='-', this stack has no NestJS image)"
else
  if [ -z "$VALIDATE_IMAGE" ]; then
    log "auto-detecting the image from container printo-${STACK}"
    VALIDATE_IMAGE="$(docker inspect -f '{{.Config.Image}}' "printo-${STACK}" 2>/dev/null || true)"
  fi
  if [ -z "$VALIDATE_IMAGE" ]; then
    warn "no api image found for ${STACK}; skipping the env pre-flight check."
    warn "the new env will be applied WITHOUT having been validated first."
  else
    log "validating against ${VALIDATE_IMAGE}"
    if ! docker run --rm --env-file "$NEW_FILE" --network none \
      --entrypoint node "$VALIDATE_IMAGE" \
      -e "require('/app/dist/src/config/env.validation').validateEnv(process.env); console.log('env ok')"; then
      rm -f "$NEW_FILE"
      die "the rendered env fails src/config/env.validation.ts (the validator's
      own complaint is immediately above this line).
      ${ENV_FILE} was NOT replaced and nothing was restarted.
      Fix the parameter under ${PARAM_PREFIX}/ and run this again."
    fi
    log "validator passed"
  fi
fi

if [ "$MODE" = "diff-only" ]; then
  section "done"
  log "diff-only: ${ENV_FILE} left untouched"
  rm -f "$NEW_FILE"
  exit 0
fi

# ── Apply ─────────────────────────────────────────────────────────────────────
# The backup is what the workflow restores if the health check goes red after
# the restart.
section "apply"
if [ -f "$ENV_FILE" ]; then
  cp -p "$ENV_FILE" "$BAK_FILE"
  log "backed up the previous env to ${BAK_FILE}"
else
  log "no previous ${ENV_FILE} to back up"
fi

mv "$NEW_FILE" "$ENV_FILE"
chmod 600 "$ENV_FILE"
log "wrote ${ENV_FILE} ($(ls -l "$ENV_FILE" | awk '{print $1, $5" bytes"}'))"
