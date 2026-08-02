# CI/CD Implementation — What Changed and Why

A record of the work that turned this repo from "build and deploy by hand" into a
one-command pipeline. For *how to use* the pipeline, see [`deployment.md`](./deployment.md).

> **Superseded, in part.** The pipeline described below now runs in GitHub
> Actions — see [`github-actions.md`](./github-actions.md). Every gate, the
> container test and the health-or-roll-back contract are unchanged; what moved
> is *where* they run and *how* the host is reached (AWS SSM via OIDC instead of
> SSH + scp). `deploy/deploy.ps1` is kept as the break-glass path and still
> works. The "Local PowerShell script, not GitHub Actions" decision in the table
> below is the one that was reversed; the rest of this document still describes
> the system accurately.

---

## The goal

> Build and test Docker images and containers locally on my PC → push to Docker Hub →
> connect to EC2 → pull and compose up. Edit `.env` and compose files from my PC without
> SSHing into EC2. Separate dev and prod environments, each with its own database, dev
> fully sandboxed. All of it automated behind one click.

## Decisions taken before building

| Question | Choice | Consequence |
|---|---|---|
| Where does the pipeline run? | ~~**Local PowerShell script**, not GitHub Actions~~ → **GitHub Actions**, with the script retained as break-glass | Originally: no CI minutes, full control, matched "build locally on my PC" literally. Reversed once the repo got a remote: a pipeline that only runs on one Windows machine cannot gate a pull request, and `dev`/`main` branch automation was worth the CI minutes. See [`github-actions.md`](./github-actions.md) |
| How are dev and prod separated? | **One EC2, two compose stacks** | Cheapest; isolation comes from the compose project name rather than a second machine |
| Where do the databases live? | **Managed Neon**, one per environment | Automated backups, no data loss on instance replacement; migrations can run from the PC because Neon is publicly reachable |
| How are `.env` files managed? | **Compose files ship; `.env` does not** | Compose changes flow from the PC; secrets stay hand-managed on the host, so a mistake locally can't overwrite production secrets |

---

## Starting state

There was **no CI/CD of any kind**. What existed:

- Images built by hand via `scripts/docker-build.bat`, pushed with an **interactive**
  `docker login` prompt — impossible to automate.
- **Two contradictory deploy architectures** living side by side:
  `scripts/deploy-blue-green.sh` (nginx, container `misk-backend`) and
  `docker-compose.prod.yml` (Traefik). Their image tags had already drifted —
  `:v1` in the prod compose vs `:v2` in the root compose.
- One environment, one database, no test gate.
- `docker-compose.dev.yml` referenced a `Dockerfile.dev` and a `start:dev` script,
  **neither of which existed**.
- **21 of 26 test suites were failing** before any of this work began.

---

## Part 1 — Blockers fixed first

These were pre-existing defects that made an automated pipeline impossible or unsafe.
None of them were optional.

### Correctness / deployability

| File | Problem | Fix |
|---|---|---|
| `Dockerfile`, `Dockerfile.worker` | No `prisma generate`. Builds only succeeded because a generated client is accidentally committed at `src/generated/prisma` (`.gitignore` has root-anchored `/generated/prisma`, which never matched it). A schema change that wasn't regenerated-and-committed would silently ship a **stale client**. | `RUN npx prisma generate` in both builder stages |
| `Dockerfile` | `npm ci --only=production` — deprecated flag | `npm ci --omit=dev` |
| `package.json` | `dotenv` was imported by the worker but was only a **transitive** dependency. `npm ci --omit=dev` in the worker image would have crashed it at startup. | Promoted to a direct dependency; lockfile regenerated |
| `package.json` | `start:prod` pointed at `dist/main`, but both Dockerfiles run `dist/src/main.js` | Corrected to `dist/src/main` |
| `docker-compose.dev.yml` | Referenced a non-existent `Dockerfile.dev` and a non-existent `start:dev` script | Deleted; replaced by `docker-compose.test.yml` |
| `.dockerignore` | Ignored `public/images` while the Dockerfile copied `public/` — shipped an empty directory | Un-ignored; also generalised `.env*` so no secret can ever be baked into an image |

### The health endpoint — the linchpin

`src/health/health.controller.ts` ran `mongoose.pingCheck('mongodb')` **on a Postgres
application**. The old blue/green script gated on this endpoint, so the gate was
meaningless at best and failing at worst.

Rewritten to check the two dependencies whose absence makes the API useless:

- Postgres, via `PrismaHealthIndicator`
- Redis, via a `PING` on the **existing** BullMQ connection (no second client)

Disk and memory threshold checks were deliberately **removed** — they flap on a busy box
and would trigger false rollbacks. This endpoint is what stage 10 polls to decide whether
to keep a deploy or revert it, so it must mean exactly one thing.

### The worker had no liveness signal

The worker has no HTTP surface, so `Dockerfile.worker` had no `HEALTHCHECK` at all.
Added to `processor.ts`:

- **A heartbeat file**, refreshed every 15s *only* while the worker is running **and**
  Redis answers `PING`. That is precisely the "silently stopped consuming" failure mode
  the `maxRetriesPerRequest: null` comment in `redis.config.ts` warns about. Stale > 60s
  = unhealthy = Docker restarts it.
- **Graceful shutdown** on SIGTERM/SIGINT. Without it, `compose up -d` during a deploy
  killed the container mid-job and left the `FileProcess` row stuck in `PROCESSING`
  until BullMQ's stall timeout.
- `dotenv` now loads the repo-root `.env` only if it exists, instead of blindly resolving
  a path that doesn't exist inside the container.

### Fail-fast environment validation

`ConfigModule.forRoot({ isGlobal: true })` had no validation, so a container could boot
with `SMTP_*`, `FRONTEND_URL`, `BACKEND_URL` and `AAMARPAY_SEARCH_URL` all missing and
only fail at request time — a half-working production environment that looks healthy.

Added `src/config/env.validation.ts`: 23 required keys, numeric and URL shape checks,
`NODE_ENV` enum. Wired into both the API (`ConfigModule.validate`) and the worker.
**This is what converts a bad `.env` into an automatic rollback** instead of silent
degradation.

### Security

`src/mail/mail.service.ts` had a **hardcoded SMTP username and password** as a fallback
in committed source. Removed; the service now uses `getOrThrow` and the app refuses to
start without real credentials.

> ⚠️ **The password is still in git history and must be rotated.** Removing it from the
> working tree does not un-leak it.

---

## Part 2 — The test suite

`npm test` cannot gate a pipeline if it doesn't pass. It didn't: **21 of 26 suites failed.**

Two distinct causes:

**19 suites** were Nest CLI scaffolds (`providers: [SomeService]` and nothing else). The
moment a service gained a constructor dependency, they failed with *"Nest can't resolve
dependencies of X"*. Rather than hand-writing mock objects across 19 files, added
`src/test/auto-mock.ts` — a `useMocker` returning a Proxy whose every property is a
`jest.fn()`. One line changed per spec. Nest still instantiates the *real* subject, so
"should be defined" keeps its (modest) meaning.

**`auth.service.spec.ts`** tested a Mongo-era API that no longer exists — `register()`,
`sendOtp()`, `sendPasswordResetLink()`, `userService.updateOne()`, `changePassword()`
with four arguments. Rewritten against the actual service, with real assertions rather
than smoke: that login never issues tokens on a bad password, that `forgotPassword`
**persists only a hash and emails only the raw token**, that reset lookups exclude expired
rows, and that `getCurrentUser` never returns the password field.

**`auth.guard.spec.ts`** called `new AuthGuard()` with zero arguments against a
two-argument constructor. Rewritten to actually test the guard: public-route bypass,
missing cookie, valid token attaching the payload, expired token rejected.

Also added a jest `modulePaths` entry — the codebase imports absolutely
(`src/generated/prisma/client`) but jest's `rootDir` is `src`, so nothing resolved.

**Result: 26/26 suites, 47 tests passing.**

---

## Part 3 — New infrastructure

### Files created

| File | Purpose |
|---|---|
| `deploy/deploy.ps1` | The pipeline. Ten stages, ~500 lines |
| `deploy/deploy-dev.bat`, `deploy/deploy-prod.bat` | Literal one-click entry points |
| `deploy/deploy.config.example.ps1` | Template for the gitignored `deploy/deploy.config.ps1` (Docker Hub token, EC2 details, Neon direct URLs) |
| `docker/docker-compose.app.yml` | **One** parameterized stack used by both environments |
| `docker/docker-compose.edge.yml` | Traefik + the unrelated `miskbd` app; deployed once, never touched by an app deploy |
| `docker/docker-compose.test.yml` | Local verification harness — throwaway Postgres/Redis + the freshly built images |
| `.env.test` | Committed on purpose; every value is fake. Satisfies env validation so the harness boots |
| `.env.dev.example`, `.env.prod.example` | Templates for the host-side env files, annotated with what must differ between them |
| `test/smoke.e2e-spec.ts` | Black-box HTTP smoke test against a **running container** |
| `src/config/env.validation.ts` | Fail-fast env contract |
| `src/test/auto-mock.ts` | Shared Nest DI auto-mocker |
| `docs/deployment.md` | Operator guide: setup, daily operations, caveats |

### Files deleted

`docker-compose.yml`, `docker-compose.prod.yml`, `docker-compose.dev.yml`,
`scripts/deploy-blue-green.sh`, `scripts/docker-{build,push,build-push}.{sh,bat}`,
`test/app.e2e-spec.ts` — all superseded or broken. This removes the second, contradictory
deploy architecture entirely.

### The environment model

```
                        ┌──────────────────────────── EC2 ─────────────────────────────┐
  api.printobd.com ───► │  printobd-edge    traefik (:80/:443, ACME) + miskbd          │
  dev-api.printobd.com  │        │                                                      │
                        │        ├── network: web ─┬── printobd-prod   api·worker·redis │
                        │                          └── printobd-dev    api·worker·redis │
                        └──────────────────────────────────────────────────────────────┘
                                   │                            │
                            Neon prod database          Neon dev database
```

Isolation comes from the **compose project name**: container names, the `internal`
network and the `redis_data` volume are all namespaced per environment. The two stacks
share only the kernel and the Traefik edge.

Traefik router/service label keys are `${STACK}`-suffixed so dev and prod cannot collide
in Traefik's configuration namespace.

**A security change worth noting:** the old `docker-compose.yml` published Redis on host
port `6379` **with no password**. In the new stack Redis sits on an internal network with
no host binding at all.

**What makes dev a sandbox** is `.env.dev` on the host: a different Neon database, a
different R2 bucket, aamarpay *sandbox* credentials, a different `JWT_SECRET` (so a leaked
dev token is worthless against prod), and dev `FRONTEND_URL`/`BACKEND_URL` — which matters
because those are the payment callback URLs.

---

## Part 4 — What the pipeline does

| # | Stage | Where | Detail |
|---|---|---|---|
| 1 | Preflight | PC | Tooling, config completeness, SSH reachability. Prod additionally requires branch `main`, a clean working tree, and a typed confirmation |
| 2 | Static gate | PC | `lint:ci`, `typecheck`, `npm test` |
| 3 | Build | PC | Both images, tagged `<env>-<git-sha>` **and** `<env>-latest`, with layer cache warmed from the previous `<env>-latest` |
| 4 | Container test | PC | Throwaway Postgres + Redis, `prisma migrate deploy` **from empty**, then the real images must pass their own healthchecks and the e2e smoke test |
| 5 | Push | Docker Hub | `--password-stdin`, so the token never enters the process table or shell history |
| 6 | Migrate | Neon | `prisma migrate deploy` against that environment's **unpooled** URL |
| 7 | Sync | EC2 | `scp` of compose files only; verifies `.env.<env>` exists on the host |
| 8 | Snapshot | EC2 | Reads `.last-good-<env>` |
| 9 | Roll | EC2 | `compose pull && up -d --remove-orphans` for that project |
| 10 | Verify | — | Polls `https://<API_HOST>/health`; on failure dumps logs and **rolls back** |

**Nothing reaches Docker Hub unless stages 2–4 pass.** A broken build cannot get near the
server.

Design points worth calling out:

- **Stage 4 is the real gate.** It runs the *actual images* — their entrypoints, their
  baked `dist/`, their env validation, their Prisma client — not an in-process Nest app
  compiled from source. The old `test/app.e2e-spec.ts` booted `AppModule` directly and
  proved nothing about what would be deployed.
- **Migrations run from the PC, not the host.** Neon is publicly reachable, so there is no
  SSH hop and the runtime images stay free of the Prisma CLI. Stage 4 migrating an *empty*
  database each run also proves the full migration history still applies cleanly before
  stage 6 touches a real database.
- **Rollback is automatic but honest.** Stage 10 restores the previous image and says so.
  It does **not** revert the schema — that limitation is stated in the output and the docs.
- Flags: `-DryRun` (print everything, change nothing), `-Rollback` (restore last known-good
  and stop), `-SkipTests` (emergency; loudly warns it removes the safety net).

---

## Judgement calls

**Lint is report-only by default.** The repo carries ~720 pre-existing ESLint errors
(mostly formatting). A gate that fails on day one only trains everyone to pass
`-SkipTests`, which defeats the entire pipeline. Auto-fixing them would have meant a
sprawling diff nobody asked for. So: lint runs and reports, `typecheck` and `npm test` are
hard gates, and `$STRICT_LINT = $true` in `deploy.config.ps1` promotes lint to a gate once
the backlog is cleared.

**The `miskbd` app was preserved.** It's a separate application parked on the same host and
not part of this repo's deploy cycle. It lives in the `edge` project so that one project
owns everything outside the printobd cycle and rolling printobd never orphans it.

**`src/generated/prisma` was left committed.** Untracking it would break local `tsc` and
`jest` for anyone who hasn't run `prisma generate`. Since both Dockerfiles now regenerate
during the build, a stale client can no longer ship — which was the actual risk.

---

## Verification status

**Verified:**

- `npm run typecheck` — clean
- `npm test` — 26/26 suites, 47 tests
- `npm run build` — emits `dist/src/main.js` and
  `dist/src/printing/file-process/processor.js`, exactly the paths both Dockerfiles `CMD`
- All three compose files parse as valid YAML
- `deploy.ps1` parses, and its preflight was exercised end-to-end: missing config, empty
  config value, and unreachable Docker daemon each produce a clean, actionable message and
  exit 1

**Not verified:** the container-test stage (4) never ran. Docker Desktop's WSL backend
fails to start on this machine — `wsl-bootstrap` exits `0xc00000fd` — and repairing it
means resetting WSL distros, which wasn't in scope. Attempting a build did surface one
real fix: the active buildx builder uses the `docker-container` driver, so `docker build`
needs `--load` or the result stays in the build cache and stage 4 would silently test the
*previous* image. That flag is in place.

Once Docker is healthy: `.\deploy.ps1 -Env dev -DryRun`, then the real run.

---

## Outstanding actions

1. **Rotate the SMTP password** that was hardcoded in `src/mail/mail.service.ts`. It is in
   git history.
2. **Create the two Neon databases** and collect both the pooled and unpooled URLs for each.
3. **Populate `.env.dev` and `.env.prod` on the EC2 host.** Several required keys —
   `AAMARPAY_SEARCH_URL`, all `SMTP_*`, `FRONTEND_URL`, `BACKEND_URL` — were absent from the
   old `.env` and the app will now refuse to boot without them.
4. **Add the `dev-api.printobd.com` DNS record**; Traefik issues the certificate on first
   request.
5. **Bootstrap the host**: `docker network create web`, create `traefik/acme.json` with
   mode 600, bring up `printobd-edge`.
6. Optionally clear the lint backlog and set `$STRICT_LINT = $true`.
