# GitHub Actions deployment guide

> **Production moved off AWS on 2026-10-12.** The host is now a VPS reached over
> SSH, and env values come from the `ENV_FILE` Environment secret instead of
> Parameter Store. Sections 3–5 below (AWS, the EC2 host, Parameter Store) and
> every mention of SSM, OIDC and `EC2_INSTANCE_ID` describe the **retired**
> setup. The current one is in [`vps-deployment.md`](vps-deployment.md). The
> branch model, the gates, the container test, migrations and the rollback
> rules in this document still apply as written.

How printobd-nestjs gets from a commit to `https://api.printobd.com`, and how to
set that up from nothing: a fresh GitHub repository, a bare EC2 instance and two
Neon databases.

Read sections 1–2 once for the model. Sections 3–6 are the first-time setup, in
order — do them in order, they build on each other. Sections 7–10 are the
day-to-day runbook.

- [1. Architecture](#1-architecture)
- [2. Branch model and workflows](#2-branch-model-and-workflows)
- [3. First-time setup: AWS](#3-first-time-setup-aws)
- [4. First-time setup: the EC2 host](#4-first-time-setup-the-ec2-host)
- [5. Environment values](#5-environment-values)
- [6. First-time setup: GitHub](#6-first-time-setup-github)
- [7. The first deploy, end to end](#7-the-first-deploy-end-to-end)
- [8. Everyday operations](#8-everyday-operations)
- [9. Rollback](#9-rollback)
- [10. Break-glass and troubleshooting](#10-break-glass-and-troubleshooting)

---

## 1. Architecture

```mermaid
flowchart TB
    subgraph gh["GitHub"]
        dev["push to dev"]
        main["merge to main"]
        wf["_deploy.yml<br/>gates → build → container test → push"]
        appr{{"production Environment<br/>required reviewer"}}
        dev --> wf
        main --> wf
        wf -.prod only.-> appr
    end

    hub[("Docker Hub<br/>hxn101/printo<br/>hxn101/worker")]
    neon[("Neon<br/>dev + prod projects")]

    wf -->|push tags| hub
    wf -->|prisma migrate deploy<br/>unpooled DIRECT_URL| neon
    wf -->|OIDC → ssm:SendCommand| ec2

    subgraph ec2["EC2 instance"]
        traefik["Traefik :80 :443<br/>project printobd-edge"]
        subgraph d["project printobd-dev"]
            dapi["printo-dev"] --- dwork["worker-dev"] --- dredis["redis-dev"]
        end
        subgraph p["project printobd-prod"]
            papi["printo-prod"] --- pwork["worker-prod"] --- predis["redis-prod"]
        end
        traefik -->|web network| dapi
        traefik -->|web network| papi
    end

    hub -.docker compose pull.-> ec2
    wf -->|"poll https://API_HOST/health"| traefik
```

Three things are worth internalising:

**The two stacks share almost nothing.** One EC2 box runs both, but they are
separate compose projects (`printobd-dev`, `printobd-prod`), which namespaces
their container names, their private `internal` network and their `redis_data`
volume. Their databases are separate Neon projects and their R2 buckets are
separate. The only things they share are the kernel and the Traefik edge.

**The edge is deployed separately and rarely.** Traefik finds the app stacks
through the Docker socket and the shared external `web` network, so rolling
either app stack never restarts TLS or re-issues a certificate.

**Nothing secret travels with a deploy.** GitHub holds no SSH key: the runner
assumes an IAM role via OIDC and sends a shell script through SSM. SSM command
text is auditable — and readable — in CloudTrail, so it carries only the compose
file, the roll script and an image tag. The stack's actual credentials live in
AWS Parameter Store and are fetched **by the instance**, not by the runner:
`render-env.sh` writes `/home/ubuntu/printobd/.env.<stack>` on the box using the
EC2 instance role, so no value is ever in a workflow log or an SSM payload. The
Docker Hub pull credential is a one-time `docker login` in the host's
`~/.docker/config.json`.

---

## 2. Branch model and workflows

```
feature/xyz ──PR──► dev ──PR──► main
     │              │            │
   ci.yml     deploy-dev.yml  deploy-prod.yml
   gates      auto, no gate   gates + reviewer approval
              dev-api.…       api.printobd.com
```

| Workflow | Trigger | What it does |
|---|---|---|
| `ci.yml` | PR into `dev`/`main`, push to any other branch | Gates + container test. Never touches a registry or a server. These are the checks to require in branch protection. |
| `deploy-dev.yml` | push to `dev`, or manual | Calls `_deploy.yml` with `stack: dev`. Fully automatic. |
| `deploy-prod.yml` | push to `main`, or manual | Calls `_deploy.yml` with `stack: prod`. Pauses at the `production` Environment for a reviewer. |
| `_deploy.yml` | called only | The pipeline itself. Not runnable directly. |
| `rollback.yml` | manual | Restore a stack to its last known-good tag, or to one you name. |
| `edge.yml` | manual | (Re)deploy Traefik. Run once during setup. |

### What `_deploy.yml` actually runs

This is `deploy/deploy.ps1` re-expressed as jobs; the gates are identical, so a
green CI run means the same thing it always did.

1. **`gates`** — `lint:ci` (report-only), `typecheck`, `test:cov` including the
   per-path coverage thresholds in `package.json`, `npm audit` (report-only),
   gitleaks, and the migration naming convention.
2. **`build`** — builds both images tagged `<stack>-<short-sha>` and
   `<stack>-latest`, loads them locally, then runs the **container test**: a
   throwaway Postgres and Redis, the whole migration history applied from empty,
   `migrate deploy` and `db seed` run **twice** to prove idempotency, a schema
   drift check, both containers waited on until their healthchecks are green, and
   the e2e smoke suite against the real image on `localhost:3105`. Only then are
   the four tags pushed — an image that did not boot never reaches Docker Hub.
3. **`deploy`** — this is the job with `environment:`, so **this is where prod
   waits for its reviewer**. Then: `prisma migrate deploy` against the unpooled
   Neon URL → read `.last-good-<stack>` from the host → ship the compose file and
   `roll.sh` over SSM and `docker compose pull && up -d` → poll
   `https://<API_HOST>/health` for 120s.
4. **Green** → record the new tag in `.last-good-<stack>`, write a run summary.
   **Not green** → dump 200 lines of container logs, roll back to the previous
   tag, verify *that* is healthy, and fail the run. The site stays up; the run
   goes red.

The health check is deliberately strict: HTTP 200 is not enough, the body must
say `status: "ok"`, which `src/health/health.controller.ts` only returns when
both Neon and the BullMQ Redis connection answered. And because it is polled from
the runner over public HTTPS, it also proves DNS, Traefik and the certificate.

---

## 3. First-time setup: AWS

The runner authenticates with a short-lived OIDC token — no AWS access keys are
stored in GitHub. You need the AWS CLI configured with admin rights for these
steps, run from your own machine.

```bash
export AWS_REGION=ap-southeast-1          # your region
export GH_REPO=hxn999/printobd-nestjs     # owner/repo
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
```

### 3.1 The OIDC provider (once per AWS account)

Skip if it already exists — check with
`aws iam list-open-id-connect-providers`.

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

### 3.2 The deploy role

The trust policy is what stops any other repository — or any other branch of
this one — from assuming this role. `sub` is pinned to the two deploy branches
and to the `production` Environment (the Environment appears in the subject once
a job declares `environment:`).

```bash
cat > trust.json <<JSON
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
      "StringLike": {
        "token.actions.githubusercontent.com:sub": [
          "repo:${GH_REPO}:ref:refs/heads/dev",
          "repo:${GH_REPO}:ref:refs/heads/main",
          "repo:${GH_REPO}:environment:dev",
          "repo:${GH_REPO}:environment:production"
        ]
      }
    }
  }]
}
JSON

aws iam create-role --role-name printobd-github-deploy \
  --assume-role-policy-document file://trust.json
```

### 3.3 The permission policy

Narrow on purpose: this role can run one SSM document on one instance and read
the results. It cannot start, stop or terminate anything.

```bash
INSTANCE_ID=i-0123456789abcdef0            # your instance

cat > policy.json <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ssm:SendCommand",
      "Resource": [
        "arn:aws:ec2:${AWS_REGION}:${ACCOUNT}:instance/${INSTANCE_ID}",
        "arn:aws:ssm:${AWS_REGION}::document/AWS-RunShellScript"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations", "ssm:ListCommands"],
      "Resource": "*"
    }
  ]
}
JSON

aws iam put-role-policy --role-name printobd-github-deploy \
  --policy-name printobd-ssm-deploy --policy-document file://policy.json

aws iam get-role --role-name printobd-github-deploy --query Role.Arn --output text
```

That ARN is the `AWS_DEPLOY_ROLE_ARN` secret in section 6.

### 3.4 Let the instance talk to SSM

The instance needs an **instance profile** with the managed policy
`AmazonSSMManagedInstanceCore`. Without it nothing else in this guide works.

```bash
aws iam create-role --role-name printobd-ec2-ssm \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam attach-role-policy --role-name printobd-ec2-ssm \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam create-instance-profile --instance-profile-name printobd-ec2-ssm
aws iam add-role-to-instance-profile --instance-profile-name printobd-ec2-ssm --role-name printobd-ec2-ssm
aws ec2 associate-iam-instance-profile --instance-id "$INSTANCE_ID" \
  --iam-instance-profile Name=printobd-ec2-ssm
```

**Verify before going further.** Give it a minute, then:

```bash
aws ssm describe-instance-information \
  --query "InstanceInformationList[?InstanceId=='${INSTANCE_ID}']"
```

The instance must appear in that list. If it does not, every deploy will hang in
`Pending` and then time out — see [10.2](#102-troubleshooting).

---

## 4. First-time setup: the EC2 host

Ubuntu 24.04 LTS, `t3.small` or larger (LibreOffice conversions are memory
hungry; the worker is capped at 1 GB but the box needs headroom), 30 GB root
volume. SSM Agent is preinstalled on Ubuntu AMIs.

### 4.1 Security group

| Port | Source | Why |
|---|---|---|
| 80 | `0.0.0.0/0` | ACME HTTP-01 challenge, and the redirect to 443 |
| 443 | `0.0.0.0/0` | the API |
| 22 | **your IP only** | break-glass and initial setup only — the pipeline never uses it |

No outbound restrictions: the host pulls from Docker Hub and talks to SSM.

### 4.2 DNS

Two A records at your DNS provider, both pointing at the instance's Elastic IP:

```
api.printobd.com       →  <elastic ip>
dev-api.printobd.com   →  <elastic ip>
```

Use an **Elastic IP**, not the ephemeral public IP — a stop/start otherwise
changes the address and silently breaks both hosts and their certificates.

Let these resolve before running `edge.yml`: Let's Encrypt validates over
HTTP-01, and failed attempts count against a rate limit.

### 4.3 Docker and the directory layout

SSH in once (this is the last time you need port 22):

```bash
ssh -i ~/.ssh/printobd-ec2.pem ubuntu@api.printobd.com

# Docker Engine + compose plugin, from Docker's own repo
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
newgrp docker

# The shared edge network. Every stack joins it; `edge.yml` also creates it
# if missing, so this is belt-and-braces.
docker network create web

mkdir -p ~/printobd/traefik
touch ~/printobd/traefik/acme.json
chmod 600 ~/printobd/traefik/acme.json   # Let's Encrypt refuses a loose file
```

> `scripts/ec2-setup.sh` in this repo is **obsolete** — it installs nginx and
> writes a MongoDB-era `.env` from before the Traefik/Prisma rewrite. Do not run
> it.

### 4.4 One-time Docker Hub login

The host pulls images on every deploy. Give it a **read-only** token so a
compromised host cannot publish images:

Docker Hub → Account Settings → Personal access tokens → New → **Read-only**.

```bash
docker login -u hxn101          # paste the read-only token as the password
```

This writes `~/.docker/config.json` and persists across reboots. It is why no
registry credential is ever sent through SSM.

### 4.5 The environment values

Seed AWS Parameter Store under `/printobd/dev/` and `/printobd/prod/` — this is
the subject of the next section, and the single most common reason a first
deploy fails. The instance role also needs read access to it; see
[docs/parameter-store.md](parameter-store.md#1-iam).

---

## 5. Environment values

**Source of truth: AWS Parameter Store**, one parameter per key at
`/printobd/<stack>/<KEY>`. `deploy/remote/render-env.sh` renders
`/home/ubuntu/printobd/.env.<stack>` from it on every roll, reading the values
with the **EC2 instance role** — so no value ever passes through GitHub Actions
or an SSM command payload, which are readable in CloudTrail for 30 days.

Nobody edits a file on the host. To change a value: edit the parameter in the
AWS console, then run the **Apply env** workflow (`diff-only` first, then
`apply`). The full operational guide is [docs/parameter-store.md](parameter-store.md).

Both the API and the worker validate every key at boot through
`src/config/env.validation.ts` and **exit** if one is wrong — which is by
design: a bad env becomes a failed health check and an automatic rollback, not a
half-working environment. `render-env.sh` runs that same validator against the
new values *before* replacing anything, so a bad parameter usually fails the
workflow instead.

`.env.dev.example` / `.env.prod.example` in the repo are the annotated key list.
Fill a copy in and seed Parameter Store from it:

```powershell
./scripts/seed-parameters.ps1 -Stack dev -EnvFile .\.env.dev -Region <region>
```

The tables below are the authoritative list of keys.

### 5.1 Required in every environment

| Key | What it is |
|---|---|
| `NODE_ENV` | `development` on dev, `production` on prod. Drives every conditional rule in 5.3. |
| `DATABASE_URL` | Neon **pooled** connection string (`…-pooler.…`). Must contain `sslmode=require` in prod. |
| `CORS_ORIGINS` | Comma-separated list of exact origins. Enforced in *every* environment, not just prod. |
| `JWT_SECRET` | ≥32 chars, `openssl rand -hex 32`. Must differ from `CSRF_SECRET` and from the other environment's. |
| `JWT_EXPIRATION_TIME` | e.g. `15m`. Must match `^\d+[smhd]$`. |
| `CSRF_SECRET` | ≥32 chars, `openssl rand -hex 32`. HMAC key for the double-submit cookie. |
| `REDIS_HOST` | `redis` — the service name on this stack's private `internal` network. |
| `REDIS_PORT` | `6379`. |
| `R2_ENDPOINT` | `https://<account>.r2.cloudflarestorage.com` |
| `R2_BUCKET` | **Different bucket per environment**, or dev uploads land in prod storage. |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | R2 API token pair. |
| `R2_PUBLIC_URL` | Public CDN base for objects. |
| `AAMARPAY_STORE_ID` | Sandbox `aamarpaytest` on dev; live store ID on prod. |
| `AAMARPAY_SIGNATURE_KEY` | Matching signature key. |
| `AAMARPAY_BASE_URL` | `https://sandbox.aamarpay.com` on dev, `https://secure.aamarpay.com` on prod. |
| `AAMARPAY_SEARCH_URL` | The `trxcheck` endpoint on the same host. |
| `FRONTEND_URL` | Where payment success/fail redirects land. |
| `BACKEND_URL` | **Must equal this stack's `API_HOST`** — it is what aamarpay calls back on. Get it wrong and IPNs for one environment arrive at the other. |

### 5.2 Optional, with defaults

| Key | Default | What it is |
|---|---|---|
| `BACKEND_PORT` | `3005` | Port inside the container. Traefik is wired to 3005; changing this means changing the compose label too. |
| `COOKIE_DOMAIN` | unset | Cookie scope. **Required in prod** (see 5.3). |
| `REDIS_PASSWORD` | unset | **Set it in both environments.** See the note below. |
| `MAX_UPLOAD_MB` | `25` | Largest accepted upload. |
| `WORKER_MAX_PDF_PAGES` | `500` | Worker-side DoS cap. |
| `WORKER_JOB_TIMEOUT_MS` | `120000` | Worker-side DoS cap. |
| `UPLOAD_QUOTA_PER_DAY` | `50` | Per-owner rolling 24h upload cap. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | unset | Not required — MailModule is currently disconnected. |

> **`REDIS_PASSWORD` is effectively required in both environments.**
> `env.validation.ts` only *demands* it when `NODE_ENV=production`, but the
> `redis` service in `docker-compose.app.yml` reads this same env file and passes
> the value to `--requirepass`. Leaving it blank starts a passwordless Redis whose
> authenticated healthcheck never goes green, so the stack never comes up.
> Generate one with `openssl rand -hex 24`. Changing it later requires recreating
> the `redis` container, not just the API.

### 5.3 Rules that only apply when `NODE_ENV=production`

A prod container refuses to start if any of these is violated:

- `COOKIE_DOMAIN` must be set (e.g. `.printobd.com`) — otherwise the cookies the
  API mints are for a host the browser will never send them back to.
- `REDIS_PASSWORD` must be set.
- `AAMARPAY_STORE_ID` must not be `aamarpaytest`, and `AAMARPAY_BASE_URL` must
  not point at `sandbox.aamarpay.com`. A copy-pasted sandbox env is otherwise a
  silent way to run production against the test gateway: orders look paid, no
  money moves.
- Every URL-shaped key must be `https`, and every entry in `CORS_ORIGINS` must be
  `https`.
- `DATABASE_URL` must contain `sslmode=require`.

Always enforced, in every environment: `JWT_SECRET` and `CSRF_SECRET` are ≥32
characters, differ from each other, and `JWT_SECRET` is not one of the known
placeholder values.

### 5.4 Pooled vs unpooled — read this one twice

Neon gives you two connection strings and they are **not** interchangeable:

| String | Where it goes | Used by |
|---|---|---|
| **Pooled** (`ep-xxx-pooler.…`) | `DATABASE_URL` in the host's `.env.<stack>` | the running API and worker |
| **Unpooled** (`ep-xxx.…`, no `-pooler`) | the `DIRECT_URL` **Environment secret** in GitHub | `prisma migrate deploy` in the pipeline |

`migrate deploy` takes advisory locks and issues DDL, neither of which survives
PgBouncer in transaction mode. Putting the pooled URL in `DIRECT_URL` produces
migrations that hang or fail in confusing ways.

Two other things that must differ between dev and prod: the **Neon project** (or
at least a Neon branch) and the **R2 bucket**.

---

## 6. First-time setup: GitHub

Push the repository first — nothing below exists until it does:

```bash
git remote add origin git@github.com:hxn999/printobd-nestjs.git
git push -u origin main
git switch -c dev && git push -u origin dev
```

### 6.1 Repository secrets

*Settings → Secrets and variables → Actions → Secrets*

| Secret | Value |
|---|---|
| `DOCKERHUB_TOKEN` | Docker Hub personal access token with **Read & Write** (this one publishes) |
| `AWS_DEPLOY_ROLE_ARN` | the role ARN from [3.3](#33-the-permission-policy) |

### 6.2 Repository variables

*…→ Variables*. These are not secret and appear in logs and image names.

| Variable | Value |
|---|---|
| `DOCKERHUB_USER` | `hxn101` |
| `AWS_REGION` | e.g. `ap-southeast-1` |
| `STRICT_LINT` | `false` for now — the repo has a ~720-error ESLint backlog. Flip to `true` once `npm run lint` has cleared it. |
| `STRICT_AUDIT` | `false` for now — mostly transitive advisories through the Nest/Prisma toolchains. Flip to `true` once cleared. |

### 6.3 Environments

*Settings → Environments*. Create two.

**`dev`** — no protection rules; that is the point.

| | Type | Value |
|---|---|---|
| `DIRECT_URL` | secret | Neon **dev**, unpooled |
| `API_HOST` | variable | `dev-api.printobd.com` |
| `EC2_INSTANCE_ID` | variable | `i-0123…` |

**`production`**

- **Required reviewers**: at least one person.
- **Deployment branches**: *Selected branches* → `main`.

| | Type | Value |
|---|---|---|
| `DIRECT_URL` | secret | Neon **prod**, unpooled |
| `API_HOST` | variable | `api.printobd.com` |
| `EC2_INSTANCE_ID` | variable | `i-0123…` (same box today) |

`EC2_INSTANCE_ID` is per-environment even though both point at one instance
today — splitting dev onto its own box later becomes a settings change rather
than a workflow change.

### 6.4 Branch protection

*Settings → Rules → Rulesets*, for both `main` and `dev`:

- Require a pull request before merging.
- Require status checks: **`Static gates`** and **`Container test`**.
- Block force pushes.
- On `main`, also require review from Code Owners (`.github/CODEOWNERS` covers
  `prisma/migrations/`, `docker/`, `.github/`, `src/payments/`, `src/auth/`).

---

## 7. The first deploy, end to end

In order. Each step assumes the previous one succeeded.

1. **Sanity-check the AWS path** from your machine — if this fails, no workflow
   will work:
   ```bash
   aws ssm describe-instance-information --query "InstanceInformationList[].InstanceId"
   aws ssm send-command --instance-ids "$INSTANCE_ID" \
     --document-name AWS-RunShellScript --parameters 'commands=["docker ps"]'
   ```
2. **Deploy the edge.** Actions → *Deploy edge (Traefik)* → Run workflow → type
   `edge`. Approve it (it uses the `production` Environment). This creates the
   `web` network, the ACME store and starts Traefik.
3. **Seed `/printobd/dev/` in Parameter Store** (section 5) and give the instance
   role read access to it. Do not skip a key — the pre-flight validator will tell
   you which one.
4. **Push to `dev`.** The run appears immediately. Expect ~10–20 minutes for the
   first one: the worker image's LibreOffice layer is ~1 GB and nothing is cached
   yet. Subsequent runs are far quicker.
5. **Verify:**
   ```bash
   curl -s https://dev-api.printobd.com/health | jq
   # {"status":"ok","info":{"database":{"status":"up"},"redis":{"status":"up"}}, ...}
   ```
6. **Prove the safety net works** before you trust it with prod. Set
   `/printobd/dev/JWT_SECRET` to something under 32 characters and run *Apply env*
   in `diff-only`: the pre-flight validator fails, nothing is written and nothing
   restarts. Then set `/printobd/dev/DATABASE_URL` to a dead host and run `apply`:
   health fails, the previous env is restored, the site stays up, the run goes
   red. Undo both.
7. **Exercise `rollback.yml`** on `dev` with the tag field blank; confirm it
   reads `.last-good-dev` and restores it.
8. **Now do production.** Seed `/printobd/prod/`, open a PR from `dev` to `main`,
   merge it, and watch the run stop at *Review pending deployments*. Approve.
   Verify `https://api.printobd.com/health`.
9. **Turn on the logs.** Actions → *Deploy observability (Loki + Grafana)* → type
   `obs`. Then `./scripts/logs-tunnel.ps1` and browse to
   <http://localhost:3000>. See [docs/observability.md](observability.md).

---

## 8. Everyday operations

**A normal change.** Branch off `dev` → PR → `ci.yml` goes green → merge → dev
deploys itself → check `https://dev-api.printobd.com/health` and the feature →
PR `dev` into `main` → merge → approve the production deployment.

**Redeploy without a code change** (a compose edit, a changed `.env` on the host,
a stuck container): Actions → *Deploy dev* / *Deploy production* → Run workflow.
It re-runs the whole pipeline against the current branch head.

**A compose change** reaches the host by being in the branch you deploy — the
pipeline ships `docker/docker-compose.app.yml` inside the SSM command on every
roll. There is nothing to copy by hand.

**An `.env` change** does not: edit the file on the host over SSM or SSH, then
run the deploy workflow so the containers are recreated with it. Changing
`REDIS_PASSWORD` also recreates the `redis` container, which drops queued jobs —
do it when the queue is idle.

**Reading a run.** The job summary at the bottom of a successful deploy shows the
tag, the commit, and the tag it replaced. That last one is what a rollback goes
back to.

---

## 9. Rollback

Actions → **Rollback** → pick the stack, leave *tag* blank, give a reason.

Blank means "restore `.last-good-<stack>`", the file on the host recording the
last tag that actually passed a health check. Naming a tag explicitly
(`prod-a1b2c3d`) restores that one instead — any tag still present on Docker Hub
works. Prod rollbacks go through the same reviewer gate as prod deploys.

**A rollback rolls images, not the database.** `prisma migrate deploy` is
forward-only; there are no down-migrations. If the deploy you are undoing also
applied a migration, that schema change is still live and the older image is now
running against a newer schema.

The discipline that makes this a non-issue is expand → deploy → contract: a
migration only ever *adds* (nullable column, new table, new enum value) in the
release that introduces it, and the *removal* ships a release later, once no
running code refers to it. Keep to that and every rollback is safe. Skip it and a
rollback across the boundary needs a hand-written repair — which is exactly the
kind of thing to think about before merging, not at 2am.

Rolling back also does not revert the compose file: the workflow ships the
compose topology from the branch you run it on. If the older image needs the
older topology, revert the repo and deploy normally instead.

---

## 10. Break-glass and troubleshooting

### 10.1 Break-glass: `deploy/deploy.ps1`

The original PowerShell pipeline is still in the repo and still works. It is the
fallback for when GitHub is down, SSM is broken, or you need to deploy something
that must not be in a branch.

```powershell
npm run deploy:dev
npm run deploy:prod                                     # asks you to type "deploy prod"
powershell -File ./deploy/deploy.ps1 -Env prod -Rollback
```

It needs `deploy/deploy.config.ps1` (copy from the `.example`) and **SSH access
from your IP on port 22** — the one thing the Actions path no longer uses. Its
stages are the same ones described in section 2; the only real difference is
that it reaches the host over SSH and scp instead of SSM.

It writes the same `.last-good-<stack>` file, so the two paths interoperate: you
can deploy with Actions and roll back with the script, or the reverse.

### 10.2 Troubleshooting

**The SSM step hangs, then fails with `TimedOut` or the invocation is missing.**
The instance is not registered with SSM. Check
`aws ssm describe-instance-information` — if the instance is absent, its instance
profile is missing or wrong ([3.4](#34-let-the-instance-talk-to-ssm)), or the
SSM Agent is not running (`sudo systemctl status amazon-ssm-agent`). A stopped
agent after an AMI change is the usual cause.

**`AccessDenied` on `sts:AssumeRoleWithWebIdentity`.** The `sub` in the trust
policy does not match. It must include the branch *and* the environment forms —
a job with `environment:` presents `repo:owner/repo:environment:production`, not
the branch form. Re-read [3.2](#32-the-deploy-role).

**Migration fails with P3009.** A previously failed migration is recorded and
Prisma refuses everything until it is resolved. For the known #39 case
(`20260714000000_aamarpay_default_gateway`, invalid SQL, superseded by
`20260728000000`) the fix is the same one the container test runs:
```bash
DATABASE_URL='<unpooled neon url>' npx prisma migrate resolve \
  --applied 20260714000000_aamarpay_default_gateway
```
Each real environment needs this exactly once. See `prisma/MIGRATIONS.md`.

**Health check returns 502 or never goes green, but the container exists.**
Almost always failed env validation — the container exits at boot and Traefik has
nothing to route to. The workflow already dumps the logs; the same by hand:
```bash
aws ssm send-command --instance-ids "$INSTANCE_ID" --document-name AWS-RunShellScript \
  --parameters 'commands=["docker logs --tail 100 printo-prod"]'
```
The last line names the offending key.

**Health check gives a certificate error.** Traefik issues per-host certificates
on first request over HTTP-01. If DNS was pointed at the box after `edge.yml`
ran, or port 80 is closed, issuance never completes. Confirm the A record, confirm
80 is open, then `docker logs traefik`. Let's Encrypt rate-limits failed attempts —
if you have been retrying, wait rather than loop.

**`toomanyrequests` pulling from Docker Hub.** The free tier rate-limits
anonymous and low-tier pulls. The host's one-time `docker login`
([4.4](#44-one-time-docker-hub-login)) raises the limit; if it still bites, the
answer is a paid plan or a move to ECR.

**The container test fails but the app works locally.** The harness starts from a
completely empty database every run, which is the point: a migration that only
works against existing data, or a seed that is not safe to re-run, fails here
rather than in production. Reproduce it locally with the same commands:
```bash
docker compose -f docker/docker-compose.test.yml --project-directory . up -d postgres redis
DATABASE_URL=postgresql://printobd:printobd@localhost:5433/printobd_test npx prisma migrate deploy
```
The `--project-directory .` is required — `env_file: [.env.test]` resolves
relative to it.

---

## Related documents

- `docs/deployment.md` — the host-level operator guide (Neon, DNS, compose layout)
- `docs/cicd-implementation.md` — why the pipeline is shaped the way it is
- `prisma/MIGRATIONS.md` — migration naming, drift and idempotency rules
- `docs/hardening-plan.md` — the numbered findings (#16, #27, #32, #39, #41, #43)
  referenced throughout the code and this guide
