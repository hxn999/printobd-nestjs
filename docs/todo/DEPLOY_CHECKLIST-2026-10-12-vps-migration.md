# Deploy checklist — production moves from AWS to the VPS (2026-10-12)

Branch `chore/vps-migration`, cut from **`dad9403`** — the commit prod last
deployed successfully (`Deploy production`, 2026-09-22 12:20 UTC). `main` is at
the same commit, so this ships **no application change and no migration**: only
the pipeline, the host scripts and docs.

Full description of the new setup: [`docs/vps-deployment.md`](../vps-deployment.md).

## Outcome (2026-10-12)

**Deployed.** `Deploy production` run `38250456961` rolled `prod-45c7750` onto
the VPS and passed its health check. `api.printobd.com` serves from
`169.58.196.146` with a Let's Encrypt certificate (expires 2027-01-10).
`Apply env` in `diff-only` (run `38253318310`) reported 0 changes, and
`Rollback` to the same tag (run `38253413000`) passed.

**Open problem — the database is now far away.** The VPS is in France
(Contabo, Lauterbourg); Neon is in `ap-southeast-1` (Singapore). A TCP connect
from the host to Neon takes about **260 ms**, where EC2 sat in the same region.
Every query pays that, and `/health` intermittently returns **503** with
`database: timeout of 1000ms exceeded` (roughly 1 request in 10). See
"Follow-ups".

## What this changes

- The deploy host is the VPS `169.58.196.146` (`deployer`), reached over SSH
  with a dedicated deploy key, instead of EC2 through AWS SSM.
- Env values come from the `production` Environment's `ENV_FILE` secret instead
  of AWS Parameter Store.
- The workflow logs the host in to Docker Hub itself.
- Only **prod** and the Traefik **edge** run on the VPS. `Deploy dev` and
  `Deploy observability` are disabled.
- Every AWS step is commented out with `AWS (retired 2026-10-12, VPS migration)`,
  not deleted.

## Already done

- [x] VPS bootstrapped with `scripts/vps-setup.sh`: Docker 29.9.0 + compose
      v5.6.0, `deployer` in the `docker` group, 2 GB swap, ufw (22/80/443),
      `~/printobd/traefik/acme.json`, `web` network, CI key authorized.
- [x] Key login as `deployer` verified against a pinned host key
      (`SHA256:59zrNMg29HwwaiE7hrKGbu2VqA0wlY6POisYePA1Dwo`).
- [x] Traefik edge up on the VPS; `http://169.58.196.146/` answers `301`.
- [x] `production` Environment: `VPS_HOST`, `VPS_USER` (variables),
      `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS` (secrets).
- [x] `render-env.sh` exercised on the VPS with dummy values in a throwaway
      directory: render, redacted diff, apply, "nothing shipped" and a
      malformed candidate.

## Pre-deploy

- [x] **`ENV_FILE` secret loaded** from the real prod values (37 keys, list in
      `.env.prod.example`):
      `gh secret set ENV_FILE --env production < .env.prod`.
      Loaded from `ec2/.env.prod` (35 keys; `SMTP_USER` / `SMTP_PASS` are empty
      and left out, `BACKEND_PORT` / `CACHE_DEBUG` absent, all four optional).
      The values are the ones that were in Parameter Store under
      `/printobd/prod/` as of 2026-09-18. Nothing needs a new value for the move: `REDIS_HOST`
      stays `redis`, `BACKEND_URL` stays `https://api.printobd.com`.
- [x] **DNS**: Namecheap → `printobd.com` → Advanced DNS → `A` record, host
      `api` → `169.58.196.146`, TTL 1 min. Leave `dev-api` alone.
- [x] `nslookup api.printobd.com 1.1.1.1` returns `169.58.196.146`.
- [ ] **Outbound IP allowlists.** The API now calls out from
      `169.58.196.146`. Check whether any of these restrict by source IP and add
      it if so: aamarpay merchant panel, Neon (IP Allow), the SMTP provider,
      Cloudflare R2 token.
- [ ] `DOCKERHUB_TOKEN` still valid (the host now logs in with it on each roll).

## Deploy

- [x] Merge `chore/vps-migration` into `main` and push. `Deploy production`
      starts on its own; the `production` Environment has no required reviewer.
- [x] Watch the `Migrate and deploy` job. Expected: `Ship the env file`,
      `Log the host in to Docker Hub`, then `Roll the stack` printing every key
      as `added` (first render on this host) and `validator passed`.
- [x] "Read the current rollback point" is empty on this first deploy. That is
      expected — and it means **a failed first deploy has nothing to roll back
      to** and leaves the failed tag running. Fix forward.

## Post-deploy verification

- [x] `curl -sS https://api.printobd.com/health` → `200`.
- [x] The certificate is Let's Encrypt, not Traefik's self-signed default:
      `curl -vI https://api.printobd.com/health 2>&1 | grep -i issuer`.
- [x] On the host: `docker ps` shows `printo-prod`, `worker-prod`, `redis-prod`
      (healthy) and `traefik`; `cat ~/printobd/.last-good-prod` is the new tag.
- [x] `ls -l ~/printobd/.env.prod` is `-rw-------`, and there is **no**
      `.env.prod.incoming` left behind.
- [ ] Sign in on the dashboard; upload a file and confirm the worker processes
      it (R2 + Redis + LibreOffice path).
- [ ] A test payment reaches the aamarpay callback (`BACKEND_URL`), and an
      email sends (SMTP).
- [ ] A print client in the field still polls successfully.
- [x] Run **Apply env** in `diff-only`: it should report `0 change(s)`.
- [x] Run **Rollback** to the tag just deployed, to prove that path over SSH.

## Watch in the logs

- `docker logs -f printo-prod` — boot-time env validation errors, Neon or Redis
  connection failures.
- `docker logs traefik` — ACME errors if the certificate did not issue.
- `free -m` on the host under real conversion load; the worker is capped at 1 GB.

## Known consequences

- **Redis starts empty.** BullMQ jobs still queued on the EC2 Redis (payment
  verification, file processing) are not carried over. Uploads that were
  mid-processing at cutover need re-uploading; payments re-verify through the
  aamarpay IPN / search path.
- **Downtime** from the DNS change until the deploy is green.
- **No log UI.** Grafana/Loki were not moved; use `docker logs`.

## Rollback

The DNS record is the switch. To go back to AWS: point `api` at
`18.138.58.51` again (if the EC2 instance is still serving) and revert the
merge commit on `main` so the workflows speak SSM again. The AWS variables,
secrets, IAM roles and Parameter Store values are all still in place.

## Follow-ups

- [ ] **Fix the VPS ↔ Neon distance.** Either move the prod Neon project to a
      European region (Frankfurt `eu-central-1` is the nearest to this host), or
      host the API in or near Singapore. Until then every request that touches
      Postgres is several hundred ms slower than it was on EC2, and `/health`
      flaps. Raising the health check's 1000 ms database timeout would hide the
      flapping but not the latency.
- [x] `PaymentsService` logs `Could not queue reconciliation for <id>: Custom Id
      cannot contain :` for a batch of payments during the boot-time payment
      sweep. Same image code as before the move, so not caused by it, but those
      reconciliations are not being queued.
      **Fixed 2026-10-14** (`08084f4`): the job id is now `verify-<tranId>`;
      BullMQ rejects custom ids containing `:`. Reconciliation had never run, so
      224 transactions sat `PENDING` (e.g. order 1401, paid but shown unpaid).
      After deploy the sweep re-checks the whole backlog with aamarpay: paid ones
      become `SUCCESS` and their orders move to `RECEIVED` (old orders may reach
      printers now). Verify: `docker logs printo-prod | grep -i 'reconcil\|PENDING'`
      shows no `Custom Id` errors, and order 1401's transaction is `SUCCESS`. A
      `left PENDING: <reason>` line means the aamarpay search call failed — check
      whether aamarpay restricts by source IP (`169.58.196.146`).

- [ ] Change the `deployer` password and disable SSH password login
      (`docs/vps-deployment.md#7-hardening`). The password was shared in chat.
- [ ] Add your own SSH public key to the VPS so you are not using the password.
- [ ] After a few stable days: stop the EC2 instance, then delete it, the
      deploy/instance IAM roles, the `/printobd/*` parameters, and the
      `AWS_REGION` / `EC2_INSTANCE_ID` / `AWS_DEPLOY_ROLE_ARN` settings on both
      GitHub Environments.
- [ ] Decide whether dev and observability get a home; both workflows carry
      instructions at the top for bringing them back.
- [ ] `docs/github-actions.md` sections 3–5 and `docs/parameter-store.md`
      describe the retired setup; fold or archive them once EC2 is gone.
- [ ] `scripts/ec2-setup.sh` is a leftover from an older project (nginx,
      `api.miskbd.com`) and is unrelated to either setup.

## Payment follow-up (2026-10-14)

`prod-37f268e` deployed (run `38606609132`). Reconciliation now queues, and
aamarpay's search API answers from `169.58.196.146` (no IP allowlist problem).
Every backlog transaction came back `pay_status: "Expired"`, which the code did
not recognise, so they held `PENDING` and retried on every sweep.

- [ ] Deploy `286d6e1`: `Expired` is classified like `Not-Available` — held
      until the 45-minute abandon deadline, then settled `CANCELLED` (not final:
      a later verified success still corrects it upward).
- [ ] After deploy: `docker logs printo-prod | grep -c 'not final: Expired'`
      stops growing; `abandoned:` lines appear; the `PENDING` count falls from
      ~180 towards 0 across a few sweeps (200 per sweep, oldest first).
- [x] Order 1401 (`B9D33A1E…`, 4.00): aamarpay reports `Expired` (checked
      2026-10-14 17:54 UTC) — it holds no payment for this transaction, so the
      order is correctly unpaid. Any deduction has to be chased with aamarpay /
      the bank. Order 1402 (4.00, 2026-10-14 03:15 UTC) paid normally through
      the callback on the VPS and printed.
