# Deploy from scratch — quickstart

Condensed checklist to go from an empty AWS account / GitHub repo to a live
`https://api.printobd.com`. This is a shorter path through material that's
covered in full detail in [`github-actions.md`](./github-actions.md) (the
canonical guide — read it if a step here is unclear or fails) and
[`deployment.md`](./deployment.md) (architecture + the manual PowerShell
break-glass path).

## 0. Prerequisites

- AWS account with admin CLI access
- A Ubuntu 24.04 EC2 instance (`t3.small`+, 30 GB disk) with an **Elastic IP**
- Two [Neon](https://neon.tech) Postgres projects/branches (dev + prod), each
  giving you a **pooled** and an **unpooled** connection string
- Docker Hub account
- Cloudflare R2 buckets (one per environment)
- A domain with DNS you control
- GitHub repo for this code

## 1. AWS — let GitHub deploy without stored credentials

```bash
export AWS_REGION=ap-southeast-1
export GH_REPO=<owner>/<repo>
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
INSTANCE_ID=i-xxxxxxxx
```

1. OIDC provider (once per account) — `aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com`
2. IAM role `printobd-github-deploy` trusted for `sub` = `repo:$GH_REPO:ref:refs/heads/dev`, `.../ref:refs/heads/main`, `.../environment:dev`, `.../environment:production`
3. Attach a narrow policy: `ssm:SendCommand` scoped to that instance + `AWS-RunShellScript`, plus `ssm:GetCommandInvocation`/`ListCommandInvocations`/`ListCommands` on `*`
4. Instance profile `printobd-ec2-ssm` with managed policy `AmazonSSMManagedInstanceCore`, attached to `$INSTANCE_ID`
5. Verify: `aws ssm describe-instance-information` must list the instance

Full commands: `github-actions.md` §3.

## 2. DNS

Point both at the instance's Elastic IP, and let them resolve before step 4:

```
api.printobd.com       → <elastic ip>
dev-api.printobd.com   → <elastic ip>
```

## 3. EC2 host setup (SSH once — the pipeline never uses SSH again)

```bash
ssh -i <key>.pem ubuntu@api.printobd.com

curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu && newgrp docker

docker network create web
mkdir -p ~/printobd/traefik
touch ~/printobd/traefik/acme.json && chmod 600 ~/printobd/traefik/acme.json

docker login -u <dockerhub-user>   # read-only token
```

Security group: 80 + 443 open to `0.0.0.0/0`, 22 restricted to your IP only.

## 4. Environment values in Parameter Store

Fill in a local copy of `.env.dev.example` / `.env.prod.example`, then push each
key to AWS Parameter Store under `/printobd/<stack>/<KEY>`:

```powershell
./scripts/seed-parameters.ps1 -Stack dev  -EnvFile .\.env.dev  -Region $REGION
./scripts/seed-parameters.ps1 -Stack prod -EnvFile .\.env.prod -Region $REGION
```

Give the **EC2 instance role** `ssm:GetParametersByPath` + `ssm:GetParameters` on
`arn:aws:ssm:$REGION:$ACCOUNT:parameter/printobd/*` and `kms:Decrypt` on
`alias/aws/ssm` — the host renders `~/printobd/.env.<stack>` from this on every
deploy. Nothing is placed on the box by hand and no value passes through GitHub.
Full detail: [parameter-store.md](parameter-store.md).

Both containers validate every key at boot (`src/config/env.validation.ts`) and
refuse to start if one's wrong; the render script runs the same validator before
it replaces anything.

Things that must differ between dev and prod: `JWT_SECRET`, `CSRF_SECRET`,
`R2_BUCKET`, the Neon project, `AAMARPAY_*` (sandbox vs live),
`FRONTEND_URL`/`BACKEND_URL`. Full key-by-key table: `github-actions.md` §5.

## 5. GitHub

```bash
git remote add origin git@github.com:<owner>/<repo>.git
git push -u origin main
git switch -c dev && git push -u origin dev
```

**Secrets** (Settings → Secrets and variables → Actions):
| Secret | Value |
|---|---|
| `DOCKERHUB_TOKEN` | Docker Hub token, **Read & Write** |
| `AWS_DEPLOY_ROLE_ARN` | ARN from step 1.2 |

**Variables**: `DOCKERHUB_USER`, `AWS_REGION`, `STRICT_LINT=false`, `STRICT_AUDIT=false`

**Environments** (Settings → Environments) — create `dev` and `production`:
| | dev | production |
|---|---|---|
| `DIRECT_URL` (secret) | Neon dev, **unpooled** | Neon prod, **unpooled** |
| `API_HOST` (var) | `dev-api.printobd.com` | `api.printobd.com` |
| `EC2_INSTANCE_ID` (var) | `$INSTANCE_ID` | `$INSTANCE_ID` |

`production` needs: required reviewer + deployment branch restricted to `main`.

**Branch protection** on `main`/`dev`: require PR, require status checks
`Static gates` + `Container test`, block force pushes.

## 6. First deploy

```bash
# sanity-check SSM path
aws ssm send-command --instance-ids "$INSTANCE_ID" \
  --document-name AWS-RunShellScript --parameters 'commands=["docker ps"]'
```

1. Actions → **Deploy edge (Traefik)** → run, type `edge`, approve → creates `web` network + starts Traefik
2. Confirm `/printobd/dev/` is seeded (step 4) — Actions → **Apply env**, stack `dev`, mode `diff-only`
3. Push to `dev` → watch the run (~10–20 min first time, image layers uncached)
4. `curl -s https://dev-api.printobd.com/health | jq` → expect `{"status":"ok",...}`
5. Seed `/printobd/prod/`, PR `dev` → `main`, merge, approve the production deployment
6. `curl -s https://api.printobd.com/health | jq`
7. Actions → **Deploy observability (Loki + Grafana)** → type `obs` → then `./scripts/logs-tunnel.ps1`

## Everyday use after this

- Normal change: branch off `dev` → PR → merge → dev auto-deploys → PR `dev`→`main` → merge → approve prod
- Env change: edit the parameter in the AWS console → Actions → **Apply env** (`diff-only`, then `apply`)
- Logs: `./scripts/logs-tunnel.ps1` → <http://localhost:3000>
- Rollback: Actions → **Rollback**, pick stack, leave tag blank to restore last known-good
- Break-glass (GitHub/SSM down): `npm run deploy:dev` / `npm run deploy:prod` from your PC — needs `deploy/deploy.config.ps1` (copy from `.example`) and SSH access on port 22

## If something breaks

See `github-actions.md` §10 — covers SSM timeouts, OIDC `AccessDenied`,
Prisma `P3009`, failed health checks, certificate issues, and Docker Hub rate
limits.
