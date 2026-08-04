# Monitoring & observability — setup and use (Grafana + Loki)

How to stand the logging stack up from nothing, and how to use it day to day for
**both environments** (`dev` and `prod`).

`docs/observability.md` is the reference for *what the stack is and why it is
shaped that way*. This file is the runbook: the ordered steps to get it running,
and the things you actually do with it once it is.

---

## What you get

One Grafana + Loki install on the single EC2 host, collecting logs from **every**
container on the box, tagged by which stack it belongs to:

| `stack` label | Where it comes from | Contains |
|---|---|---|
| `dev` | compose project `printobd-dev` | `api`, `worker`, `redis` for the dev environment |
| `prod` | compose project `printobd-prod` | `api`, `worker`, `redis` for production |
| `edge` | compose project `printobd-edge` | `traefik` — TLS, routing, access logs for both |
| `obs` | compose project `printobd-obs` | Loki, Grafana and Alloy's own logs |

Dev and prod are **not** separate observability installs. They are separate
compose projects on one host, and one Alloy collects both; the `stack` label is
what separates them. That is deliberate — an incident usually needs you to
compare the two, and a second Grafana would double the memory footprint of an
8 GB box for nothing.

Scope: **logs only**. No metrics, no traces, no alerting. See
[What this deliberately does not cover](#what-this-deliberately-does-not-cover).

---

## Part 1 — First-time setup

Do this once per AWS account. If the stack is already running (Grafana answers
on the tunnel), skip to [Part 2](#part-2--using-it).

### 1.1 Prerequisites on the host

Nothing observability-specific. The instance needs what it already needs to run
the app:

- Docker + the compose plugin (`scripts/ec2-setup.sh`)
- the SSM agent, reachable — `aws ssm describe-instance-information` lists it
- the **instance role** with `deploy/iam/instance-parameter-store.json` attached,
  so the box can read `/printobd/obs/` itself
- **at least 4 GB free on `/`.** Loki keeps 7 days of chunks on the root volume.
  `roll-obs.sh` hard-fails under 2 GB and warns under 4 GB, on purpose — check
  before you start:

  ```bash
  aws ssm send-command --instance-ids <id> --document-name AWS-RunShellScript \
    --parameters 'commands=["df -h /","docker system df"]'
  ```

### 1.2 Prerequisites on your machine

- **AWS CLI v2**, authenticated (`aws sts get-caller-identity` must work)
- the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)
  — the tunnel silently is not a thing without it
- your IAM user/role carrying `deploy/iam/operator-parameter-store.json`, which
  grants both the Parameter Store writes below and
  `ssm:StartSession` on `AWS-StartPortForwardingSession`

### 1.3 Seed Grafana's credentials into Parameter Store

The obs stack has exactly two settings, so there is no point running
`seed-parameters.ps1` for it. Put them in by hand (see `.env.obs.example`):

```bash
aws ssm put-parameter --region <region> --type String \
  --name /printobd/obs/GF_SECURITY_ADMIN_USER --value admin

aws ssm put-parameter --region <region> --type SecureString \
  --name /printobd/obs/GF_SECURITY_ADMIN_PASSWORD --value "$(openssl rand -base64 24)"
```

These are Grafana's own settings, not the app's — `render-env.sh` is invoked
with `VALIDATE_IMAGE=-` for this stack so the NestJS env validator is skipped.

Read the password back whenever you need to log in:

```bash
aws ssm get-parameter --region <region> --with-decryption \
  --name /printobd/obs/GF_SECURITY_ADMIN_PASSWORD --query Parameter.Value --output text
```

> Grafana is not on the internet — it binds `127.0.0.1` — but it displays
> production logs, and anyone with a shell on the box can reach port 3000. Treat
> this password as guarding real data.

### 1.4 Confirm the GitHub Environment is configured

The workflow runs under the **`production`** Environment (the obs stack can read
prod logs, so it is gated by the same reviewers). It needs:

- `vars.EC2_INSTANCE_ID`
- `vars.AWS_REGION`
- `secrets.AWS_DEPLOY_ROLE_ARN`

The workflow validates all three up front and fails with a named error if one is
missing.

### 1.5 Deploy the stack

**Actions → Deploy observability (Loki + Grafana) → Run workflow**, type `obs`
in the confirm box.

This is a manual, standalone workflow by design: an app deploy must never
restart log collection, or the logs of the deploy you are debugging are the ones
that go missing.

What it does: base64s every config file into an SSM command (none of them holds
a secret), writes them under `/home/ubuntu/printobd/observability/`, renders
`.env.obs` from Parameter Store using the **instance** role, and runs
`roll-obs.sh` → `docker compose -p printobd-obs up -d`.

### 1.6 Verify

Open the tunnel:

```powershell
./scripts/logs-tunnel.ps1 -InstanceId i-0123456789abcdef0 -Region ap-southeast-1
```

Browse <http://localhost:3000>, log in with the credentials from §1.3, then
check, in order:

1. **Connections → Data sources → Loki** — provisioned, `http://loki:3100`,
   "Save & test" is green. (It is `editable: false`; that is intended.)
2. **Dashboards → PrintOBD** → **PrintOBD logs** exists.
3. On the dashboard, the **Stack** dropdown offers `dev`, `prod`, `edge`, `obs`.
   If a stack is missing, nothing from it has been ingested yet — see
   [Troubleshooting](#troubleshooting).
4. Hit an endpoint on each environment and watch the line arrive:

   ```bash
   curl -s https://dev-api.printobd.com/health
   curl -s https://api.printobd.com/health
   ```

Expect a **burst of backfill** on first start: Alloy reads each container's
existing `json-file` history. Lines older than the 7-day retention are rejected
with `entry too far behind` — expected, harmless, and it settles within a minute.

Ctrl-C in the PowerShell window ends the tunnel.

---

## Part 2 — Using it

### Opening it

Always the same one command; there is no public URL, no certificate and no
login page facing the internet. Access is granted by an IAM identity and every
session lands in CloudTrail.

```powershell
./scripts/logs-tunnel.ps1 -InstanceId <id> -Region <region>
```

Pass `-LocalPort 3001` if something already owns 3000. (Links generated *inside*
Grafana will still say 3000 — `GF_SERVER_ROOT_URL` is fixed.)

### The dashboard

**PrintOBD logs** (`/d/printobd-logs`) — three controls:

- **Stack** — `dev` / `prod` / `edge` / `obs`. **This is the environment switch.**
  Everything below re-queries when you change it.
- **Service** — `api`, `worker`, `redis`, `traefik`. Multi-select.
- **Search** — a plain substring applied to every panel at once.

Four panels:

| Panel | Query |
|---|---|
| Lines per service | `sum by (service) (count_over_time({stack="$stack", service=~"$service"} \|= "$search" [$__auto]))` |
| Errors per service | same, plus `\|~ "(?i)(error\|fatal\|exception)"` |
| Logs | `{stack="$stack", service=~"$service"} \|= "$search"` |
| Errors only | `{stack="$stack"} \|~ "(?i)(error\|fatal\|exception\|unhandled)" \|= "$search"` |

The **Errors only** panel ignores the Service selector on purpose: an `api`
error is very often explained by a `worker` error a second earlier.

### Triaging a reported error

`AllExceptionsFilter` (`src/common/all-exceptions.filter.ts`) hands the client a
`requestId` and logs the real stack trace against it server-side. Paste the id
into **Search** and the trace is the top result.

The Loki datasource also defines a derived field on `requestId`, so any id
appearing in a log line is clickable and jumps straight to that filter.

### Comparing dev and prod

Anything you can do per-stack you can do across both — drop the `stack` label or
match on it:

```logql
{service="api"} |= "<requestId>"                       # both environments at once
{stack=~"dev|prod", service="worker"} |= "libreoffice"
sum by (stack) (count_over_time({service="api"} |~ "(?i)error" [5m]))
```

Two ways to see them side by side: open **Explore** in a split view (one pane per
stack), or open the dashboard in two browser tabs with a different **Stack**
selected in each.

### Useful queries (Explore)

```logql
{stack="prod", service="api"}                       # everything the API said
{stack="prod"} |~ "(?i)payment"                     # payments across services
{stack="dev", service="worker"} |= "libreoffice"    # conversion failures
{stack="edge", service="traefik"} |= "api.printobd.com"
{stack="prod"} | detected_level = "error"           # Loki 3's own level detection
sum by (service) (count_over_time({stack="prod"}[5m]))
```

### Verifying a deploy

After a roll, the containers are new but the labels are unchanged, so the stream
is continuous. Set **Stack** to the environment you deployed, **Service** to
`api`, and the time range to the last 15 minutes: you should see the Nest boot
banner and route mapping, then normal traffic. Which build a given line came
from is answered by its timestamp against the deploy's run log — there is no
`image` label, deliberately (it would resolve to a sha256 ID and mint a fresh
Loki stream on every deploy).

---

## Changing the stack

All config is in `docker/observability/` and everything on the box is rendered
from it. **Editing a dashboard in the Grafana UI is not persisted**
(`allowUiUpdates: false`) — that is intentional, so what is running is always
what is in git.

| To change | Edit | Then |
|---|---|---|
| A dashboard | `docker/observability/grafana/dashboards/printobd-logs.json` | Re-run **Deploy observability** |
| Retention, ingestion caps | `docker/observability/loki-config.yaml` | Re-run **Deploy observability** |
| What gets collected / labels | `docker/observability/alloy-config.alloy` | Re-run **Deploy observability** |
| Datasource settings | `.../provisioning/datasources/loki.yaml` | Re-run **Deploy observability** |
| Grafana admin password | `/printobd/obs/GF_SECURITY_ADMIN_PASSWORD` in the AWS console | **Apply env** workflow, stack `obs` |

To iterate on a dashboard: edit it in the UI, **Export → Save to file → Export
for sharing externally = off**, drop the JSON over the repo file, commit, re-run
the workflow.

Adding a new stack needs no change at all: Alloy keeps any container in a
compose project matching `printobd-*` and derives `stack` from the suffix.

---

## Operating it

### Disk

Loki holds 7 days on an 8 GB root volume that already needs `docker image prune`
on every roll. `roll-obs.sh` refuses to deploy under 2 GB free and warns under
4 GB.

If it gets tight, either grow the EBS volume (resize + `growpart` + `resize2fs`,
no instance replacement needed) or lower `retention_period` in
`loki-config.yaml` and re-run the workflow. The compactor is enabled, so
retention actually deletes — without it the setting is decorative.

### Guardrails already in place

- `ingestion_rate_mb: 4` / burst 8 — a crash-looping worker cannot write the
  disk full in an afternoon
- `max_streams_per_user: 5000` — far above the couple of dozen real streams;
  only a label explosion trips it
- `reject_old_samples` at the 168h boundary — a container returning with a
  backlog cannot silently rewrite history
- `json-file` (10 MB × 3) stays configured on **every** service, so
  `docker compose logs` still works on the box if the obs stack is down, and the
  deploy pipeline's own failure-log capture is unaffected

### Fallback when Grafana is down

```bash
aws ssm send-command --instance-ids <id> --document-name AWS-RunShellScript \
  --parameters 'commands=["docker compose -p printobd-prod -f /home/ubuntu/printobd/docker-compose.app.yml logs --tail 200 api"]'
```

This is the pre-Loki path, and why it was worth replacing: SSM truncates output
at 24 000 characters and the history dies with the container.

---

## Troubleshooting

**A stack is missing from the Stack dropdown.**
Nothing from it has been ingested. Either no container of that project is
running, or Alloy is not seeing it. Check Alloy is up and what it discovered:

```bash
docker compose -p printobd-obs -f /home/ubuntu/printobd/docker-compose.obs.yml ps
docker logs alloy --tail 100
```

**No logs at all, from anything.**
Check Loki is healthy — the compose healthcheck hits `/ready`, and Alloy will not
start until it passes:

```bash
docker exec loki wget -q -O- http://127.0.0.1:3100/ready
docker logs loki --tail 100
```

**Grafana asks for a password you do not have.**
Read it from Parameter Store (§1.3). If it was never seeded, `.env.obs` renders
empty and Grafana falls back to its own default — seed it and run **Apply env**
with stack `obs`.

**The tunnel will not open.**
`session-manager-plugin` not on PATH, no `ssm:StartSession` on
`AWS-StartPortForwardingSession`, the SSM agent not reporting, or something
local already owns port 3000 (`-LocalPort 3001`).

**`entry too far behind` in Alloy's logs.**
Backfill older than the 7-day retention being rejected. Expected on first start
and after a long outage.

**A dashboard edit disappeared.**
Working as configured. Change the JSON in the repo and re-run the workflow.

---

## Optional: running the stack on your laptop

Not part of the deployed setup, but the compose file is self-contained, so you
can point a local Grafana at your local containers when developing:

```bash
cd docker
printf 'GF_SECURITY_ADMIN_USER=admin\nGF_SECURITY_ADMIN_PASSWORD=admin\n' > .env.obs
docker compose -p printobd-obs -f docker-compose.obs.yml up -d
```

Grafana lands on <http://localhost:3000> the same way. Alloy keeps any compose
project named `printobd-*`, so run your app stack with a matching project name
(`docker compose -p printobd-local ...`) and it shows up under **Stack** as
`local`. Keep `.env.obs` out of git — `.gitignore` already covers `.env*`.

---

## What this deliberately does not cover

No metrics, no traces, no alerting, no uptime monitoring. `/health` already
covers Postgres and Redis, and the deploy pipeline already rolls back on a red
health check, so the gap this stack was built to close was *"I cannot see what
production said"* — and that is closed. Alerting on top of Loki (Grafana's
built-in alert rules against a `count_over_time` on the errors query) is a
sensible next step if it turns out to be needed; it is not there today.

---

## See also

- `docs/observability.md` — design rationale: why Alloy over the log driver, why
  no `image` label, how the labels are derived
- `docs/parameter-store.md` — how `/printobd/<stack>/` and `render-env.sh` work
- `docs/deployment.md`, `docs/github-actions.md` — the deploy pipeline this sits
  beside
