#!/usr/bin/env bash
#
# One-time bootstrap for the production VPS. Turns a stock Ubuntu 24.04 box into
# something the GitHub Actions pipeline can deploy to over SSH.
#
#   sudo DEPLOY_USER=deployer DEPLOY_PUBKEY="ssh-ed25519 AAAA... printobd-ci" \
#     bash vps-setup.sh
#
# Environment:
#   DEPLOY_USER    the account CI logs in as                 (default deployer)
#   DEPLOY_PUBKEY  public half of the CI deploy key. Appended to that account's
#                  authorized_keys if it is not already there. Optional: leave
#                  it out to re-run the rest without touching SSH access.
#   SWAP_SIZE      size of the swapfile to create if the box has no swap at all
#                  (default 2G; "0" skips it)
#
# Idempotent: every step checks before it changes anything, so re-running it on
# a host that is already set up is safe and is how you repair a drifted one.
#
# What it deliberately does NOT do:
#   - touch sshd_config. Turning off password login is a separate, deliberate
#     step taken only after key login has been proven, because getting it wrong
#     locks everyone out. See docs/vps-deployment.md#hardening.
#   - start the app. The Traefik edge is brought up by the `Deploy edge`
#     workflow (or by hand, see the docs), and the app by `Deploy production`.

set -euo pipefail

DEPLOY_USER="${DEPLOY_USER:-deployer}"
DEPLOY_PUBKEY="${DEPLOY_PUBKEY:-}"
SWAP_SIZE="${SWAP_SIZE:-2G}"

log() { echo "[vps-setup] $*"; }

[ "$(id -u)" -eq 0 ] || { echo "run this with sudo" >&2; exit 1; }
id "$DEPLOY_USER" >/dev/null 2>&1 || { echo "no such user: $DEPLOY_USER" >&2; exit 1; }

DEPLOY_HOME="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"
REMOTE_DIR="${DEPLOY_HOME}/printobd"

export DEBIAN_FRONTEND=noninteractive

# ── Docker Engine + the compose plugin, from Docker's own apt repository ──────
# Not `apt install docker.io` and not the snap: the pipeline calls
# `docker compose` (the v2 plugin), which Ubuntu's own package does not ship.
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  log "docker already installed: $(docker --version)"
else
  log "installing Docker Engine"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  # shellcheck disable=SC1091
  codename="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${codename} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  log "installed: $(docker --version), $(docker compose version)"
fi
systemctl enable --now docker >/dev/null

# The deploy account runs docker without sudo, so CI never needs a password.
# Be clear about what this is: membership of `docker` is root-equivalent on this
# host. That is the same authority the SSM agent had on EC2 (it ran as root).
if id -nG "$DEPLOY_USER" | tr ' ' '\n' | grep -qx docker; then
  log "${DEPLOY_USER} is already in the docker group"
else
  usermod -aG docker "$DEPLOY_USER"
  log "added ${DEPLOY_USER} to the docker group (takes effect on its next login)"
fi

# ── Swap ──────────────────────────────────────────────────────────────────────
# The worker runs LibreOffice and Ghostscript under a 1 GB cap. With no swap at
# all, a burst past physical memory goes straight to the OOM killer, which picks
# its own victim. A small swapfile turns that into a slow request instead.
if [ "$SWAP_SIZE" = "0" ]; then
  log "swap: skipped (SWAP_SIZE=0)"
elif [ -n "$(swapon --noheadings --show 2>/dev/null)" ]; then
  log "swap already present"
else
  log "creating a ${SWAP_SIZE} swapfile"
  fallocate -l "$SWAP_SIZE" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  # Prefer RAM; swap is the safety net, not the working set.
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-printobd-swap.conf
  sysctl -q -p /etc/sysctl.d/99-printobd-swap.conf
fi

# ── Firewall ──────────────────────────────────────────────────────────────────
# SSH is allowed BEFORE the firewall is enabled, in that order, always.
#
# Note the limit of this: Docker publishes container ports by writing its own
# iptables rules, which ufw does not see. That is fine here because the only
# published ports are Traefik's 80 and 443 - but it means "ufw says closed" is
# not proof a port is closed. Never publish Redis or Grafana on 0.0.0.0.
if command -v ufw >/dev/null 2>&1; then
  ufw allow OpenSSH >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
  log "ufw: $(ufw status | head -1)"
else
  log "ufw not installed - skipping the firewall"
fi

# ── The deploy directory ──────────────────────────────────────────────────────
install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" -m 750 "$REMOTE_DIR" "$REMOTE_DIR/traefik"
# Let's Encrypt refuses to use a world-readable account store.
if [ ! -f "$REMOTE_DIR/traefik/acme.json" ]; then
  install -o "$DEPLOY_USER" -g "$DEPLOY_USER" -m 600 /dev/null "$REMOTE_DIR/traefik/acme.json"
fi
log "deploy dir: ${REMOTE_DIR}"

# `web` is external and shared by the edge and every app stack.
docker network inspect web >/dev/null 2>&1 || docker network create web >/dev/null
log "docker network 'web' present"

# ── The CI deploy key ─────────────────────────────────────────────────────────
if [ -n "$DEPLOY_PUBKEY" ]; then
  install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" -m 700 "$DEPLOY_HOME/.ssh"
  auth="$DEPLOY_HOME/.ssh/authorized_keys"
  touch "$auth"
  if grep -qxF "$DEPLOY_PUBKEY" "$auth"; then
    log "deploy key already authorized"
  else
    echo "$DEPLOY_PUBKEY" >> "$auth"
    log "deploy key authorized for ${DEPLOY_USER}"
  fi
  chown "$DEPLOY_USER:$DEPLOY_USER" "$auth"
  chmod 600 "$auth"
else
  log "DEPLOY_PUBKEY not given - authorized_keys left untouched"
fi

log "done. Next: bring the edge up, then deploy. See docs/vps-deployment.md."
