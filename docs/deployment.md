# Deployment

> **The normal path is now GitHub Actions** — push to `dev` and it deploys
> itself; merge to `main` and it deploys after a reviewer approves. See
> [`github-actions.md`](./github-actions.md), which is also the guide for setting
> up a host from scratch.
>
> This document describes the local PowerShell pipeline, which is retained as the
> break-glass path. The two share the host, the compose files and the
> `.last-good-<stack>` rollback marker, so they interoperate: you can deploy with
> Actions and roll back with the script, or the reverse.

One command from your PC builds, tests, pushes, migrates and deploys:

```powershell
.\deploy\deploy.ps1 -Env dev      # or: npm run deploy:dev   / double-click deploy\deploy-dev.bat
.\deploy\deploy.ps1 -Env prod     # or: npm run deploy:prod  / double-click deploy\deploy-prod.bat
```

---

## What happens when you run it

| # | Stage | Where | Notes |
|---|---|---|---|
| 1 | Preflight | PC | Tooling, `deploy/deploy.config.ps1`, SSH reachability. Prod additionally requires branch `main`, a clean tree, and a typed confirmation. |
| 2 | Static gate | PC | `lint:ci` (report-only), `typecheck`, `npm test`. |
| 3 | Build | PC | `printo` + `worker` images tagged `<env>-<git-sha>` and `<env>-latest`. |
| 4 | Container test | PC | Throwaway Postgres + Redis, `prisma migrate deploy` from empty, then the **real images** must pass their healthchecks and the e2e smoke test. |
| 5 | Push | Docker Hub | Non-interactive login via access token. |
| 6 | Migrate | Neon | `prisma migrate deploy` against that environment's database. |
| 7 | Sync | EC2 | `scp` of the compose files only. |
| 8 | Snapshot | EC2 | Reads `.last-good-<env>` for rollback. |
| 9 | Roll | EC2 | `docker compose pull && up -d` for that stack. |
| 10 | Verify | — | Polls `https://<API_HOST>/health`. **Auto-rolls back** on failure. |

Nothing reaches Docker Hub unless stages 2–4 pass.

**Flags:** `-DryRun` (print everything, change nothing) · `-SkipTests` (emergency; removes the safety net) · `-Rollback` (restore the last known-good tag and stop).

---

## Architecture

One EC2 instance runs three independent compose projects:

```
                        ┌───────────────────────────── EC2 ─────────────────────────────┐
  api.printobd.com ───► │  printobd-edge     traefik (:80/:443, Let's Encrypt)          │
  dev-api.printobd.com  │        │                                                       │
                        │        ├── network: web ──┬── printobd-prod  api · worker · redis
                        │                           └── printobd-dev   api · worker · redis
                        └───────────────────────────────────────────────────────────────┘
                                   │                              │
                            Neon prod database            Neon dev database
```

Isolation comes from the **compose project name**: container names, the `internal`
network and the `redis_data` volume are all namespaced per environment, so dev and
prod share only the kernel and the Traefik edge. Redis is not published to the host
in either stack.

`docker/docker-compose.app.yml` is a single parameterized file used by both stacks, driven by
`STACK`, `IMAGE_TAG`, `API_HOST` and `DOCKERHUB_USER`.

**Sandboxing dev** is a property of `.env.dev` on the host: a different Neon database,
a different R2 bucket, aamarpay **sandbox** credentials, a different `JWT_SECRET`, and
dev `FRONTEND_URL`/`BACKEND_URL`. Redis is already isolated by the project name.

---

## One-time setup

### 1. Neon

Create two databases and collect **two URLs each**:

- **Pooled** (`…-pooler.…`) → goes in `.env.dev` / `.env.prod` on the host as `DATABASE_URL`.
- **Unpooled/direct** → goes in `deploy/deploy.config.ps1` as `DIRECT_URL`. `prisma migrate deploy` must not run through PgBouncer.

Both need `?sslmode=require`. A Neon **branch** of prod makes an ideal dev database: instant, copy-on-write, and resettable.

### 2. Your PC

```powershell
Copy-Item deploy\deploy.config.example.ps1 deploy\deploy.config.ps1
notepad deploy\deploy.config.ps1
```

Fill in the Docker Hub access token (hub.docker.com → Account Settings → Personal access tokens → **Read & Write**), the EC2 host/user/key, and the per-environment `API_HOST` + `DIRECT_URL`. The file is gitignored.

### 3. DNS

Point `dev-api.printobd.com` (A record) at the EC2 elastic IP. Traefik issues the certificate automatically on first request.

### 4. EC2 host

```bash
ssh ubuntu@<host>
mkdir -p /home/ubuntu/printobd/traefik
cd /home/ubuntu/printobd

# Shared edge network — every stack attaches to this.
docker network create web

# ACME store must exist and be private, or Traefik refuses to use it.
touch traefik/acme.json && chmod 600 traefik/acme.json
```

Env values live in **AWS Parameter Store**, not in a file you place on the host.
Fill in a local copy of the templates in this repo (`.env.dev.example`,
`.env.prod.example`) and seed them:

```powershell
./scripts/seed-parameters.ps1 -Stack prod -EnvFile .\.env.prod -Region <region>
./scripts/seed-parameters.ps1 -Stack dev  -EnvFile .\.env.dev  -Region <region>
```

`deploy/remote/render-env.sh` then writes `/home/ubuntu/printobd/.env.<stack>` on
the box on every roll, reading the values with the **instance** role — so nothing
secret is ever shipped by the pipeline or visible in a workflow log. To change a
value afterwards, edit it in the AWS console and run the **Apply env** workflow.
See [parameter-store.md](parameter-store.md).

Every key in the templates is **required**. The API and worker both run
`src/config/env.validation.ts` at boot and exit if one is missing — which is what turns
a bad `.env` into an automatic rollback rather than a half-working environment. Note
that `AAMARPAY_SEARCH_URL`, all `SMTP_*`, `FRONTEND_URL`, `BACKEND_URL` were **not** in
the old `.env` and must be added.

Then bring up the edge (once — app deploys never touch it):

```bash
# copy the compose files up first, or just run `.\deploy\deploy.ps1 -Env dev` which scp's them
docker compose -p printobd-edge -f docker-compose.edge.yml up -d
```

The edge project holds nothing but Traefik, so it needs no env file of its own.
(An unrelated `miskbd` app used to be parked here; it has been removed, along with
the `.env.miskbd` this section used to require.)

### 5. First deploy

```powershell
.\deploy\deploy.ps1 -Env dev -DryRun    # read the plan
.\deploy\deploy.ps1 -Env dev            # then for real
.\deploy\deploy.ps1 -Env prod
```

The first deploy of an environment has no `.last-good-<env>` file, so stage 10 has
nothing to roll back to — it will say so and leave the stack up.

---

## Everyday operations

**Change a compose setting** (memory limit, Redis flags, a new service): edit
`docker/docker-compose.app.yml` here, run `.\deploy\deploy.ps1 -Env dev`. Stage 7 ships it. No SSH.

**Change an env var:** edit `/home/ubuntu/printobd/.env.<env>` on the host, then
`ssh … "cd /home/ubuntu/printobd && STACK=dev IMAGE_TAG=$(cat .last-good-dev) API_HOST=dev-api.printobd.com DOCKERHUB_USER=hxn101 docker compose -p printobd-dev -f docker-compose.app.yml up -d"`.

**Roll back:** `.\deploy\deploy.ps1 -Env prod -Rollback`.

**Reset the dev database:** delete and re-branch it in Neon, then
`npx prisma migrate deploy` with `DATABASE_URL` set to the dev `DIRECT_URL`.

**Run the container harness by hand:**

```powershell
docker compose -f docker/docker-compose.test.yml --project-directory . up -d
$env:DATABASE_URL='postgresql://printobd:printobd@localhost:5433/printobd_test'
npx prisma migrate deploy
$env:E2E_BASE_URL='http://localhost:3105'; npm run test:e2e
docker compose -f docker/docker-compose.test.yml --project-directory . down -v
```

---

## Things worth knowing

- **Migrations run before the new code is live** (stage 6 precedes stage 9), so
  migrations must be backward-compatible with the currently-running version.
  An automatic rollback restores the old *image* — it does **not** revert the schema.
  For a destructive change, use the expand/contract pattern across two deploys.
- **Lint is report-only.** The repo carries ~720 pre-existing ESLint errors (mostly
  formatting; `npm run lint` auto-fixes the bulk). Once cleared, set
  `$STRICT_LINT = $true` in `deploy.config.ps1` to make it a hard gate.
  Typecheck and unit tests are already hard gates.
- **The prod images have no Prisma CLI.** That is why migrations run from your PC
  against Neon rather than on the host.
- **`src/generated/prisma` is committed** but both Dockerfiles now run
  `prisma generate` during the build, so a stale committed client can never ship.
- **The SMTP password previously hardcoded in `src/mail/mail.service.ts` is in git
  history.** It has been removed from the source, but it must be **rotated**.
