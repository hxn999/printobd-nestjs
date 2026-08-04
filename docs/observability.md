# Logs — Grafana + Loki

> Standing the stack up for the first time, or looking for the step-by-step of
> using it per environment? See **[docs/observability-setup.md](observability-setup.md)**.
> This file is the design rationale.

`api`, `worker`, `redis` and `traefik` logs from **every** stack land in one
searchable place. No SSH, no `aws ssm send-command`, no 24 000-character
truncation, and logs survive a container being replaced.

## Opening it

Grafana binds `127.0.0.1:3000` on the instance and nothing else. There is no
`logs.printobd.com`, no certificate and no login page facing the internet.
Access goes through an AWS Systems Manager tunnel, so an IAM identity is the
thing that grants it and every session is in CloudTrail.

```powershell
./scripts/logs-tunnel.ps1 -InstanceId i-0123456789abcdef0 -Region ap-southeast-1
```

Then <http://localhost:3000> → dashboard **PrintOBD logs**. Ctrl-C ends it.

Needs AWS CLI v2, an authenticated profile, and the
[Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html).
Credentials come from `/printobd/obs/` in Parameter Store:

```bash
aws ssm get-parameter --region <region> --with-decryption \
  --name /printobd/obs/GF_SECURITY_ADMIN_PASSWORD --query Parameter.Value --output text
```

## The dashboard

Two selectors and a search box:

- **Stack** — `dev`, `prod`, `edge` (Traefik) or `obs`.
- **Service** — `api`, `worker`, `redis`, `traefik`. Multi-select.
- **Search** — a plain substring filter applied to every panel.

Panels: lines per service, errors per service, the full log stream, and an
errors-only stream that ignores the Service selector on purpose — an `api` error
is often explained by a `worker` error a second earlier.

### Triaging a reported error

`AllExceptionsFilter` (`src/common/all-exceptions.filter.ts`) returns a
`requestId` to the client and logs the real stack trace against it server-side.
Paste that id into **Search** and the trace is the top result.

### Useful queries

Ad-hoc LogQL in **Explore**:

```logql
{stack="prod", service="api"}                       # everything the API said
{stack="prod"} |~ "(?i)payment"                     # payments across services
{stack="dev", service="worker"} |= "libreoffice"    # conversion failures
sum by (service) (count_over_time({stack="prod"}[5m]))
```

## How it works

| Piece | Role |
|---|---|
| **Grafana Alloy** | reads the Docker logs API over a read-only socket mount, labels each stream, pushes to Loki |
| **Loki** | stores it on the root volume, 7-day retention, compactor enabled |
| **Grafana** | the UI, provisioned entirely from files in `docker/observability/` |

Labels come from the compose labels Docker already sets, so nothing needs to
change when a stack is rolled:

- `stack` — from the compose project (`printobd-prod` → `prod`)
- `service` — from the compose service name
- `container` — the container name

Loki 3 adds a `detected_level` of its own, which is worth filtering on.

Alloy re-discovers containers every 10s, so the containers `roll.sh` creates on
each deploy are picked up automatically. Note that on first start it reads each
container's existing `json-file` history, so expect a burst of backfill —
anything older than the 7-day retention is rejected, which is expected and
harmless. Collection is via the logs API rather
than the Loki Docker log-driver plugin, deliberately: the plugin sits in the
container start path and can block a deploy when Loki is unavailable.

The `json-file` driver stays configured on every service (10 MB × 3), so
`docker compose logs` still works on the box if the obs stack is down, and the
deploy pipeline's own failure-log capture is unaffected.

## Deploying and changing it

Config lives in `docker/observability/`. It is deployed by its own manual
workflow — **Actions → Deploy observability (Loki + Grafana)**, type `obs` to
confirm — for the same reason `edge.yml` is separate: an app deploy must never
restart log collection, or the logs of the deploy you are debugging are the ones
that go missing.

Editing a dashboard in the Grafana UI is not persisted. Change
`docker/observability/grafana/dashboards/printobd-logs.json` and re-run the
workflow, so what is on the box is always what is in git.

To change the Grafana password: edit `/printobd/obs/GF_SECURITY_ADMIN_PASSWORD`
in the console, then run **Apply env** with stack `obs`.

## Disk

Loki keeps 7 days on the root volume, which is 8 GB and already needs
`docker image prune` on every roll. `roll-obs.sh` refuses to deploy with under
2 GB free and warns under 4 GB.

If it gets tight, either grow the EBS volume (resize + `growpart` + `resize2fs`,
no instance replacement) or lower `retention_period` in
`docker/observability/loki-config.yaml` and re-run the workflow. Check with:

```bash
aws ssm send-command --instance-ids <id> --document-name AWS-RunShellScript \
  --parameters 'commands=["df -h /","docker system df"]'
```

## What this does not do

No metrics, no alerting, no uptime monitoring — logs only. `/health` already
covers Postgres and Redis, and the deploy pipeline already rolls back on a red
health check. Alerting on top of Loki is a later step if it turns out to be
needed.
