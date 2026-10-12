#!/usr/bin/env bash
#
# Render /home/deployer/printobd/.env.<stack> from the candidate file the
# workflow shipped. Runs ON the VPS, sent there by GitHub Actions over SSH
# (see .github/actions/ssh-exec).
#
#   render-env.sh <stack> [diff-only|apply]
#
# Environment:
#   REMOTE_DIR      where the env files live      (default /home/deployer/printobd)
#   VALIDATE_IMAGE  image to run the boot-time env validator in, before anything
#                   is restarted. Blank = auto-detect from the running api
#                   container; "-" = skip validation (used for the obs stack,
#                   which has no NestJS image).
#   DEBUG           1 = also turn on `set -x`. Off by default only because the
#                   trace is noisy, not because it is unsafe: no env value is
#                   ever held in a shell variable here (they go
#                   file -> python -> file), so xtrace cannot expand one.
#
# ── Where the values come from ────────────────────────────────────────────────
# The GitHub Environment's ENV_FILE secret: a whole .env file, one KEY=value per
# line. The workflow pipes it over SSH stdin into .env.<stack>.incoming (0600).
# This script turns that candidate into .env.<stack> - but only after diffing
# it and running the app's own validator over it, so a bad value fails the
# workflow instead of the stack.
#
# AWS (retired 2026-10-12, VPS migration): the values used to be read here from
# Parameter Store (/printobd/<stack>/<KEY>) with the EC2 instance role. That
# code is commented out below, not deleted. See docs/vps-deployment.md.
#
# ── The one rule for everything this script prints ────────────────────────────
# It is deliberately LOUD, because every diagnosis of a failed render so far has
# been an inference from too little output. Key names, byte counts, timestamps
# and file modes are all fair game and all get printed.
#
# A VALUE is never printed. Not truncated, not partially masked, not "just this
# once for debugging". If you add a diagnostic here, it prints something ABOUT a
# value - its length, its type - and never the value itself. This output lands
# in the GitHub Actions log.

set -Eeuo pipefail

[ "${DEBUG:-0}" = "1" ] && set -x

# ── Logging ───────────────────────────────────────────────────────────────────
# Timestamps because stdout and stderr reach the Actions log with no ordering
# guarantee, and "which of these two happened first" has mattered.
_ts() { date -u '+%H:%M:%S'; }
log()     { echo "[$(_ts)] $*"; }
warn()    { echo "[$(_ts)] WARN  $*" >&2; }
section() { echo; echo "[$(_ts)] ═══ $* ═══"; }
die()     { echo "[$(_ts)] FATAL $*" >&2; exit 1; }

# Where did it blow up, and on what. With `set -e` and no ERR trap, a failing
# command anywhere in here exits silently with a bare status code, which is how
# earlier rounds of this bug produced a Python traceback and no context.
trap 'rc=$?; echo "[$(_ts)] FATAL line ${LINENO}: \`${BASH_COMMAND}\` exited ${rc}" >&2' ERR

# AWS (retired 2026-10-12, VPS migration)
# # The awscli v2 static install location, called by absolute path throughout.
# # Nothing here resolves `aws` through PATH - see the install block below.
# AWS_BIN=/usr/local/bin/aws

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

REMOTE_DIR="${REMOTE_DIR:-/home/deployer/printobd}"
VALIDATE_IMAGE="${VALIDATE_IMAGE:-}"
# PARAM_PREFIX="/printobd/${STACK}" # AWS (retired 2026-10-12, VPS migration)
SOURCE_LABEL="the ENV_FILE secret"
ENV_FILE="${REMOTE_DIR}/.env.${STACK}"
INCOMING_FILE="${ENV_FILE}.incoming"
NEW_FILE="${ENV_FILE}.new"
BAK_FILE="${ENV_FILE}.bak"

# Every file this script touches holds credentials.
umask 077
mkdir -p "$REMOTE_DIR"

WORK_DIR="$(mktemp -d)"
# The candidate goes too, on every exit path: it holds every credential the
# stack has, and a leftover one would be picked up by the next roll.
trap 'rm -rf "$WORK_DIR"; rm -f "$INCOMING_FILE"' EXIT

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

# AWS (retired 2026-10-12, VPS migration): everything from here to the end of
# this commented block fetched the env from Parameter Store with the EC2
# instance role. The env now arrives as a file - see "source" below.
#
# # ── The AWS CLI is not on a stock Ubuntu AMI ──────────────────────────────────
# # Installed here rather than in the workflow so a rebuilt host self-heals on the
# # first deploy instead of failing with "aws: command not found".
# #
# # Always the official curl+unzip installer, never `snap install aws-cli`: a
# # snap mounted by one process tree (e.g. an interactive SSH session) is not
# # guaranteed visible to another (the long-running amazon-ssm-agent service),
# # since each was cloned from a different mount namespace - `sudo which aws`
# # can find /snap/bin/aws via secure_path while it's still unusable from
# # anything the SSM agent spawns. Confirmed on this host: a manual `snap
# # install aws-cli` was visible to an SSH session but not to this script,
# # while a snap installed BY this script (same process tree as its own later
# # use of it) worked fine. The static binary from awscliv2.zip under
# # /usr/local/bin has no mount to propagate, so it has no such gap.
# #
# # Neither `command -v aws` NOR `aws --version` is a sufficient test, and both
# # have now failed here in turn:
# #
# #   command -v aws  - /snap/bin/aws is an ordinary wrapper script that stays on
# #                     disk, and stays resolvable, even when the squashfs it
# #                     execs into is not mounted in this namespace.
# #   aws --version   - the same wrapper can answer --version perfectly well
# #                     while every real API call yields nothing on stdout, so
# #                     the probe passes and the install below never runs.
# #
# # So do not probe for "some working aws" at all. Test for THE binary we want,
# # by path, and call it by path everywhere below. PATH never enters into it.
# section "aws cli"
# log "candidates on this host:"
# for candidate in /usr/local/bin/aws /usr/bin/aws /snap/bin/aws; do
#   if [ -e "$candidate" ]; then
#     log "  $(ls -ld "$candidate" 2>&1)"
#   else
#     log "  ${candidate} - absent"
#   fi
# done
# log "PATH would resolve 'aws' to: $(command -v aws 2>/dev/null || echo '<nothing>')"
#
# if [ ! -x "$AWS_BIN" ]; then
#   log "no ${AWS_BIN} - installing awscliv2"
#   apt-get update -qq
#   apt-get install -y -qq unzip curl
#   curl -sSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "${WORK_DIR}/awscliv2.zip"
#   log "downloaded $(wc -c <"${WORK_DIR}/awscliv2.zip" | tr -d ' ') bytes of awscliv2.zip"
#   unzip -q "${WORK_DIR}/awscliv2.zip" -d "$WORK_DIR"
#   "${WORK_DIR}/aws/install" --update
#   [ -x "$AWS_BIN" ] || die "aws CLI install did not produce ${AWS_BIN}"
#   log "installed"
# fi
# log "using      ${AWS_BIN}"
# log "version    $("$AWS_BIN" --version 2>&1)"
#
# # The CLI cannot always infer the region from the instance profile alone, and a
# # missing region fails with an opaque "You must specify a region".
# if [ -z "${AWS_DEFAULT_REGION:-}" ]; then
#   log "AWS_DEFAULT_REGION unset - asking IMDSv2"
#   imds_token="$(curl -sS -m 5 -X PUT "http://169.254.169.254/latest/api/token" \
#     -H "X-aws-ec2-metadata-token-ttl-seconds: 60" || true)"
#   [ -n "$imds_token" ] || warn "IMDSv2 token request returned nothing (hop limit? IMDS disabled?)"
#   AWS_DEFAULT_REGION="$(curl -sS -m 5 -H "X-aws-ec2-metadata-token: ${imds_token}" \
#     "http://169.254.169.254/latest/meta-data/placement/region" || true)"
#   export AWS_DEFAULT_REGION
#   log "region from IMDS: ${AWS_DEFAULT_REGION:-<none>}"
# else
#   log "region from environment: ${AWS_DEFAULT_REGION}"
# fi
# [ -n "${AWS_DEFAULT_REGION:-}" ] || die "could not determine the AWS region"
#
# # Which role is doing the reading. When this fails on permissions, this line is
# # the one you need in order to fix the policy - without it "AccessDenied" does
# # not say WHO was denied.
# section "identity"
# if caller_id="$("$AWS_BIN" sts get-caller-identity --output json 2>"${WORK_DIR}/sts.err")"; then
#   log "$(printf '%s' "$caller_id" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("arn     %s" % d.get("Arn","?"))')"
#   log "$(printf '%s' "$caller_id" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("account %s" % d.get("Account","?"))')"
# else
#   warn "sts get-caller-identity failed - the instance profile may be missing entirely"
#   cat "${WORK_DIR}/sts.err" >&2 || true
# fi
#
# # ── Fetch ─────────────────────────────────────────────────────────────────────
# section "fetch ${PARAM_PREFIX}/"
# log "region ${AWS_DEFAULT_REGION}, recursive, with-decryption"
# fetch_rc=0
# "$AWS_BIN" ssm get-parameters-by-path \
#   --path "${PARAM_PREFIX}/" \
#   --recursive \
#   --with-decryption \
#   --output json >"${WORK_DIR}/params.json" 2>"${WORK_DIR}/aws.err" || fetch_rc=$?
#
# log "exit code  ${fetch_rc}"
# log "stdout     $(wc -c <"${WORK_DIR}/params.json" | tr -d ' ') bytes"
# log "stderr     $(wc -c <"${WORK_DIR}/aws.err" | tr -d ' ') bytes"
# if [ -s "${WORK_DIR}/aws.err" ]; then
#   echo "----- aws stderr -----" >&2
#   cat "${WORK_DIR}/aws.err" >&2
#   echo "----------------------" >&2
# fi
#
# if [ "$fetch_rc" -ne 0 ]; then
#   die "could not read ${PARAM_PREFIX}/ - does the instance role (see the identity
#       section above) have ssm:GetParametersByPath and kms:Decrypt on it?
#       See docs/parameter-store.md."
# fi
#
# # The exit code alone has proven not to be enough here twice.
# if [ ! -s "${WORK_DIR}/params.json" ]; then
#   die "get-parameters-by-path returned NO output for ${PARAM_PREFIX}/ despite
#       exiting 0. That is the broken-CLI signature, not an IAM problem: check
#       the 'aws cli' section above for which binary actually ran."
# fi
#
# # Not the content - just enough shape to tell "valid JSON, zero parameters"
# # from "valid JSON, wrong shape" from "not JSON at all", which are three very
# # different bugs that all used to surface as one JSONDecodeError.
# log "first byte '$(head -c 1 "${WORK_DIR}/params.json")'  (expect '{')"
#
# # ── Inventory ─────────────────────────────────────────────────────────────────
# # One line per parameter: name, type, version, when it changed, and how long
# # the value is. The LENGTH is here because a silently truncated or
# # accidentally-empty secret is otherwise invisible until the app crash-loops.
# section "parameters found"
# python3 - "${WORK_DIR}/params.json" <<'PYTHON'
# import json
# import sys
#
# with open(sys.argv[1], encoding="utf-8") as fh:
#     doc = json.load(fh)
#
# params = doc.get("Parameters", [])
# print("  %-34s %-12s %4s %8s  %s" % ("NAME", "TYPE", "VER", "BYTES", "LAST MODIFIED"))
# for p in sorted(params, key=lambda x: x.get("Name", "")):
#     modified = str(p.get("LastModifiedDate", "?"))[:19]
#     print("  %-34s %-12s %4s %8d  %s" % (
#         p.get("Name", "?"),
#         p.get("Type", "?"),
#         p.get("Version", "?"),
#         len(p.get("Value", "")),
#         modified,
#     ))
# print("  %d parameter(s); NextToken=%s" % (len(params), doc.get("NextToken", "none")))
# PYTHON
#
# # get-parameters-by-path pages at 10 results. If a NextToken ever shows up
# # above, the render below is silently working from a partial env - which would
# # look exactly like "someone deleted half my parameters".
# if python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("NextToken") else 1)' \
#      "${WORK_DIR}/params.json" 2>/dev/null; then
#   die "the response was PAGINATED (NextToken present) - this script would only
#       render the first page. Add --no-paginate handling before trusting it."
# fi

# ── Source: the candidate file the workflow shipped ───────────────────────────
# The "Ship the env file" step writes the Environment's ENV_FILE secret to
# .env.<stack>.incoming over SSH stdin, mode 0600. That file is consumed here
# and removed on exit whatever happens (see the EXIT trap), so a candidate never
# lingers on disk and a stale one can never be picked up by a later roll.
#
# No candidate is not an error when an env file already exists: that is the
# auto-rollback inside a deploy, or someone running roll.sh by hand on the box.
# Both mean "roll the image, leave the env alone".
section "source"
if [ ! -f "$INCOMING_FILE" ]; then
  if [ -f "$ENV_FILE" ]; then
    log "no ${INCOMING_FILE} - nothing was shipped for this roll"
    log "keeping ${ENV_FILE} exactly as it is"
    echo "env-changed=false"
    exit 0
  fi
  die "no ${INCOMING_FILE} and no ${ENV_FILE} either - there is no env to run
      ${STACK} with. Run a workflow that ships one (Deploy, Apply env), or see
      docs/vps-deployment.md for placing it by hand."
fi
log "incoming   $(ls -l "$INCOMING_FILE" | awk '{print $1, $5" bytes"}')"

# python3 rather than a shell loop: it ships on stock Ubuntu, and it can
# enforce the value rules below in the same pass without a value ever being
# held in a shell variable.
section "render"
cat >"${WORK_DIR}/render.py" <<'PYTHON'
import re
import sys

src_path, out_path, label = sys.argv[1], sys.argv[2], sys.argv[3]

KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
rendered, problems, empty = {}, [], []

with open(src_path, encoding="utf-8-sig") as fh:
    for number, raw in enumerate(fh, 1):
        # The workflow already strips \r, but this file can also be placed by
        # hand, and a trailing \r would silently become part of the value.
        line = raw.rstrip("\r\n")
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "=" not in line:
            problems.append("line %d: not KEY=value" % number)
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key.startswith("export "):
            key = key[len("export "):].strip()
        if not KEY_RE.match(key):
            # The key is printed, the value never is - and a line that fails
            # here may well be a value that wrapped, so do not echo it.
            problems.append("line %d: not a valid env var name" % number)
            continue
        if key in rendered or key in empty:
            problems.append("%s: defined more than once" % key)
            continue
        # A .env file is usually written with quotes around anything holding a
        # space (SMTP_FROM in the examples is). compose strips ONE layer of
        # surrounding quotes from env_file values, so stripping it here keeps
        # what the validator sees identical to what the container gets, and
        # stops a doubly-quoted value shipping literal quote characters into
        # the container. That is the bug commit df168bb fixed.
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if value != value.strip():
            sys.stderr.write("  NOTE %s has leading/trailing whitespace (%d bytes)\n"
                             % (key, len(value)))
        if value == "":
            # Left OUT rather than written as `KEY=`: env.validation.ts treats
            # an empty required key as missing, and an empty optional one as
            # set-but-invalid. An empty line is almost always an unfilled
            # template row. This is what Parameter Store enforced for us.
            empty.append(key)
            continue
        rendered[key] = value

if problems:
    sys.stderr.write("FATAL: bad entries in %s\n" % label)
    for problem in problems:
        sys.stderr.write("  - %s\n" % problem)
    sys.exit(1)

if not rendered:
    sys.stderr.write("FATAL: %s holds no KEY=value lines at all\n" % label)
    sys.exit(1)

# One line per key: its name and how long the value is. The LENGTH is here
# because a silently truncated or accidentally-empty secret is otherwise
# invisible until the app crash-loops.
print("  %-34s %8s" % ("KEY", "BYTES"))
for key in sorted(rendered):
    print("  %-34s %8d" % (key, len(rendered[key].encode("utf-8"))))
for key in sorted(empty):
    print("  %-34s %8s" % (key, "empty - left out"))
print("  %d key(s) rendered, %d empty and left out" % (len(rendered), len(empty)))

with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
    fh.write("# Rendered from %s - DO NOT EDIT BY HAND.\n" % label)
    fh.write("# Change the secret, then run the apply-env workflow.\n")
    # Values are written verbatim and UNQUOTED - see the quote handling above.
    for key in sorted(rendered):
        fh.write("%s=%s\n" % (key, rendered[key]))

sys.stderr.write("rendered %d keys into %s\n" % (len(rendered), out_path))
PYTHON

python3 "${WORK_DIR}/render.py" "$INCOMING_FILE" "$NEW_FILE" "$SOURCE_LABEL"
chmod 600 "$NEW_FILE"
log "candidate  $(ls -l "$NEW_FILE" | awk '{print $1, $5" bytes"}')"

# ── Redacted diff ─────────────────────────────────────────────────────────────
# This output travels back into the Actions log, so it names keys and never
# values.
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
            # differs from the candidate by exactly that whitespace compare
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
  log "unchanged: ${ENV_FILE} already matches ${SOURCE_LABEL}"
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
      Fix the value in ${SOURCE_LABEL} and run this again."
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
