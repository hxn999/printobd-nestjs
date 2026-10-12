# Deploying to the VPS

How printobd-nestjs gets from a commit on `main` to `https://api.printobd.com`
now that production runs on a VPS instead of AWS.

This replaces the AWS half of [`github-actions.md`](github-actions.md) and all
of [`parameter-store.md`](parameter-store.md). The gates, the image build, the
container test, the migration step and the health-or-roll-back contract are
unchanged and are still described in `github-actions.md` — only *how the
pipeline reaches the host* and *where the env comes from* moved.

- [1. What changed](#1-what-changed)
- [2. Architecture](#2-architecture)
- [3. GitHub settings](#3-github-settings)
- [4. Setting up a VPS from nothing](#4-setting-up-a-vps-from-nothing)
- [5. Everyday operations](#5-everyday-operations)
- [6. Break-glass](#6-break-glass)
- [7. Hardening](#7-hardening)
- [8. What was retired, and how to go back](#8-what-was-retired-and-how-to-go-back)

---

## 1. What changed

| | AWS (until 2026-10-12) | VPS (now) |
|---|---|---|
| Host | EC2 `i-00735d12e2222c242`, user `ubuntu` | `169.58.196.146`, Ubuntu 24.04, user `deployer` |
| How the runner reaches it | OIDC role → `ssm:SendCommand` | SSH with a dedicated deploy key |
| Remote exec action | `.github/actions/ssm-exec` | `.github/actions/ssh-setup` + `ssh-exec` |
| Where env values live | Parameter Store, `/printobd/<stack>/<KEY>` | the Environment's `ENV_FILE` secret |
| Who fetches the env | the instance, with its IAM role | the runner ships it over SSH stdin |
| Docker Hub pull credential | one-time manual `docker login` on the box | the workflow logs the host in on every roll |
| Deploy directory | `/home/ubuntu/printobd` | `/home/deployer/printobd` |
| Stacks on the host | dev, prod, edge, observability | **prod and edge only** |

The application itself did not change. `@aws-sdk/*` in `src/r2/` talks to
Cloudflare R2, not AWS, and stays.

---

## 2. Architecture

```mermaid
flowchart TB
    subgraph gh["GitHub"]
        main["push to main"]
        wf["_deploy.yml<br/>gates → build → container test → push"]
        main --> wf
    end

    hub[("Docker Hub<br/>hxn101/printo<br/>hxn101/worker")]
    neon[("Neon<br/>prod project")]

    wf -->|push tags| hub
    wf -->|prisma migrate deploy<br/>unpooled DIRECT_URL| neon
    wf -->|"SSH (deploy key)<br/>env file + roll script"| vps

    subgraph vps["VPS 169.58.196.146"]
        traefik["Traefik :80 :443<br/>project printobd-edge"]
        subgraph p["project printobd-prod"]
            papi["printo-prod"] --- pwork["worker-prod"] --- predis["redis-prod"]
        end
        traefik -->|web network| papi
    end

    hub -.docker compose pull.-> vps
    wf -->|"poll https://api.printobd.com/health"| traefik
```

A deploy, step by step, once the images are built and pushed:

1. `prisma migrate deploy` runs **from the runner** against Neon (unchanged).
2. `ssh-setup` installs the deploy key and the pinned host key on the runner.
3. **Ship the env file** — the `ENV_FILE` secret is piped over SSH stdin into
   `/home/deployer/printobd/.env.prod.incoming` (mode 0600).
4. **Log the host in to Docker Hub** — the token is piped the same way.
5. `ssh-exec` sends `docker-compose.app.yml`, `roll.sh` and `render-env.sh`
   and runs `roll.sh prod <tag> <api-host> <dockerhub-user>`.
6. `roll.sh` pulls the image, then `render-env.sh` turns the candidate into
   `.env.prod`: it prints which **keys** changed (never values), runs
   `src/config/env.validation.ts` from the image about to start, keeps the old
   file as `.env.prod.bak`, and only then replaces it. A bad value stops here,
   before any container is touched.
7. `docker compose up -d`, then the runner polls `/health` over public HTTPS
   and rolls back to `.last-good-prod` if it never goes green.

### Where a secret is and is not

- **In GitHub**: `ENV_FILE`, `VPS_SSH_KEY`, `DOCKERHUB_TOKEN`, `DIRECT_URL`.
- **On the wire**: inside the SSH session only, on stdin. Never in a command
  line, never inside an `ssh-exec` `script:`.
- **On the host**: `.env.prod` and `.env.prod.bak` (0600, owned by `deployer`),
  and the Docker Hub credential in `~/.docker/config.json`.
- **In the Actions log**: key names and byte counts. `render-env.sh` never
  prints a value; keep it that way if you add a diagnostic.

---

## 3. GitHub settings

All on the **`production` Environment** (Settings → Environments), except the
two Docker Hub ones which are repository-level.

| Name | Kind | Value |
|---|---|---|
| `API_HOST` | variable | `api.printobd.com` |
| `VPS_HOST` | variable | `169.58.196.146` |
| `VPS_USER` | variable | `deployer` |
| `VPS_PORT` | variable, optional | SSH port, defaults to `22` |
| `VPS_SSH_KEY` | secret | private half of the CI deploy key (OpenSSH format) |
| `VPS_KNOWN_HOSTS` | secret | output of `ssh-keyscan -t ed25519 <host>` |
| `ENV_FILE` | secret | the whole prod `.env`, one `KEY=value` per line |
| `DIRECT_URL` | secret | unpooled Neon string, for migrations |
| `DOCKERHUB_USER` | repo variable | `hxn101` |
| `DOCKERHUB_TOKEN` | repo secret | Docker Hub access token |

The old `AWS_REGION`, `EC2_INSTANCE_ID` and `AWS_DEPLOY_ROLE_ARN` are still
there and are read by nothing. Delete them when EC2 is torn down.

### `ENV_FILE`

The key list is [`.env.prod.example`](../.env.prod.example). To load or replace
the secret from a filled-in file:

```bash
gh secret set ENV_FILE --env production < .env.prod
```

Rules `render-env.sh` enforces on it:

- One `KEY=value` per line; blank lines and `#` comments are ignored.
- One layer of surrounding quotes is stripped (`SMTP_FROM="Printo <a@b>"` is
  fine), which is exactly what compose would do.
- A key with an **empty** value is left out entirely, so an unfilled template
  row reads as "missing" to the validator rather than "set but empty".
- A duplicate key, or a line that is not `KEY=value`, fails the render.

GitHub secrets cannot be read back. Keep the source file somewhere you trust
(a password manager), not in the repo — `.env.*` is gitignored.

---

## 4. Setting up a VPS from nothing

For rebuilding this host or adding another. Needs a sudo-capable account.

1. **Make a deploy key** (on your machine, no passphrase — CI cannot type one):

   ```bash
   ssh-keygen -t ed25519 -N "" -C printobd-ci-github-actions -f printobd_ci
   ```

2. **Bootstrap the host** with [`scripts/vps-setup.sh`](../scripts/vps-setup.sh).
   It installs Docker Engine and the compose plugin, adds the deploy user to
   the `docker` group, creates a 2 GB swapfile if there is no swap, opens
   22/80/443 in ufw, creates `~/printobd/traefik/acme.json` and the `web`
   network, and authorizes the deploy key. It is idempotent.

   ```bash
   scp scripts/vps-setup.sh deployer@<host>:
   ssh -t deployer@<host> "sudo DEPLOY_USER=deployer DEPLOY_PUBKEY='$(cat printobd_ci.pub)' bash vps-setup.sh"
   ```

3. **Store the SSH settings** in the `production` Environment:

   ```bash
   gh variable set VPS_HOST --env production --body <host>
   gh variable set VPS_USER --env production --body deployer
   gh secret set VPS_SSH_KEY --env production < printobd_ci
   ssh-keyscan -t ed25519 <host> | gh secret set VPS_KNOWN_HOSTS --env production
   ```

   Then delete the private key file; GitHub is now the only holder.

4. **Load `ENV_FILE`** (section 3).

5. **Point DNS at the host**: an `A` record for `api.printobd.com` →
   the VPS address. Traefik gets its certificate over HTTP-01, so this has to
   resolve *before* the first request, and the deploy's health check fails
   until it does.

6. **Bring the edge up**: run the **Deploy edge (Traefik)** workflow (type
   `edge` to confirm). Once, then only when `docker-compose.edge.yml` changes.

7. **Deploy**: push to `main`, or run **Deploy production** manually.

---

## 5. Everyday operations

| I want to… | Do this |
|---|---|
| Ship code | Merge to `main`. `Deploy production` runs. |
| Change an env value | Update `ENV_FILE`, run **Apply env** in `diff-only`, read which keys changed, then run it in `apply`. |
| Undo a deploy | Run **Rollback** (blank tag = the last known-good one). Images only — migrations are not reverted. |
| Change Traefik | Edit `docker/docker-compose.edge.yml`, run **Deploy edge**. |
| Read logs | `ssh deployer@169.58.196.146`, then `docker logs -f --tail 200 printo-prod` (or `worker-prod`, `redis-prod`, `traefik`). |
| See what is running | `cd ~/printobd && cat .last-good-prod && docker ps` |

`Apply env` restarts the stack with `--force-recreate`, so it is a brief
outage. If the health check fails afterwards it restores `.env.prod.bak` and
recreates again — but the `ENV_FILE` secret is still the bad one, so fix it
before the next deploy re-applies it.

There is no Grafana on this host: the observability stack was not moved, and
its workflow is disabled. Container logs are capped at 3 × 10 MB each by the
compose files.

---

## 6. Break-glass

Everything the pipeline does can be done by hand on the host, as `deployer`.

**Roll a specific tag without GitHub** (uses the env file already on disk):

```bash
cd ~/printobd
bash roll.sh prod prod-<short-sha> api.printobd.com hxn101
```

**Take the stack down / bring it back:**

```bash
cd ~/printobd
export STACK=prod IMAGE_TAG="$(cat .last-good-prod)" API_HOST=api.printobd.com DOCKERHUB_USER=hxn101
docker compose -p printobd-prod -f docker-compose.app.yml down
docker compose -p printobd-prod -f docker-compose.app.yml up -d
```

**Put back the previous env:** `cp -p .env.prod.bak .env.prod`, then the
`up -d --force-recreate` form of the command above.

**Common failures**

| Symptom in the Actions log | Cause |
|---|---|
| `Host key verification failed` | The VPS was rebuilt or its host key rotated. Re-capture `VPS_KNOWN_HOSTS` (section 4, step 3) — after confirming the change was expected. |
| `Permission denied (publickey)` | The deploy key is not in `~deployer/.ssh/authorized_keys`, or `VPS_SSH_KEY` holds a different key. |
| `Load key … invalid format` | The secret was pasted with a missing final newline or as a PuTTY `.ppk`. It must be the OpenSSH private key, whole. |
| `permission denied … docker.sock` | `deployer` is not in the `docker` group. Re-run `vps-setup.sh`. |
| `FATAL: bad entries in the ENV_FILE secret` | A malformed or duplicated line; the message names the line number or key. |
| `the rendered env fails src/config/env.validation.ts` | A missing or invalid value; the validator's own message is just above. Nothing was restarted. |
| Health check times out, containers are up | DNS does not point here, or Traefik has not got a certificate yet. `docker logs traefik`. |

---

## 7. Hardening

Done by `vps-setup.sh`: ufw allows only 22, 80 and 443; Redis is not published
to the host; the deploy key is used only by CI.

Still worth doing, by hand, **after** key login has been proven:

1. **Change the `deployer` password.** It has sudo.
2. **Turn off SSH password login**, in a session you keep open while you test a
   second one — a mistake here locks everyone out:

   ```bash
   printf 'PasswordAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/00-printobd.conf
   sudo sshd -t && sudo systemctl reload ssh
   ```

   Make sure your own public key is in `authorized_keys` first; the CI key
   should not double as a personal one.

Two things to know about this host:

- **Membership of the `docker` group is root-equivalent.** The deploy key can
  therefore do anything on the box. That is the same authority the SSM agent
  had on EC2; it is simply held by a key in GitHub now instead of an IAM role.
- **Docker bypasses ufw for published ports.** `ufw status` is not proof a port
  is closed. Only Traefik's 80/443 are published; keep it that way.

---

## 8. What was retired, and how to go back

Nothing AWS-related was deleted. It was commented out with the marker
`AWS (retired 2026-10-12, VPS migration)`, so `git grep "AWS (retired"` lists
every site.

| Thing | State |
|---|---|
| `.github/actions/ssm-exec` | Kept, unused |
| OIDC `id-token: write`, "Assume the deploy role" steps, `EC2_INSTANCE_ID` / `AWS_*` checks | Commented out in `_deploy.yml`, `rollback.yml`, `apply-env.yml`, `edge.yml`, `deploy-prod.yml` |
| Parameter Store fetch in `deploy/remote/render-env.sh` | Commented out; the diff / validate / backup / apply half is live |
| `deploy-dev.yml` | Disabled — no dev stack on the VPS |
| `observability.yml`, `deploy/remote/roll-obs.sh`, `docker-compose.obs.yml` | Disabled / unused — not moved |
| `scripts/seed-parameters.ps1`, `scripts/logs-tunnel.ps1`, `deploy/iam/*.json` | Kept, unused |
| The EC2 instance, its IAM roles, the Parameter Store values | Untouched in AWS. Tear down separately. |

To bring **dev** back, give the `dev` Environment its own `VPS_*` settings and
`ENV_FILE`, point `dev-api.printobd.com` at that host, and undo the two edits
at the top of `deploy-dev.yml`. `rollback.yml` and `apply-env.yml` need `dev`
added back to their stack choices.
