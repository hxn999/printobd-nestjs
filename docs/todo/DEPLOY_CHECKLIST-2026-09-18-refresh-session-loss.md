# Deploy checklist — hourly forced re-login on the dashboard (2026-09-18)

Branch `fix/refresh-session-loss`, cut from **`b4c12f5`** — the commit prod is
actually running. `main` is two commits ahead (`a4b90d6`, `62f22bb`); prod was
rolled back to `prod-b4c12f5` on 2026-09-01 08:49 UTC (run `33312966678`,
reason *"cannot print multiple pages"*) and has not been deployed since.
**Nothing from those two commits is included here, deliberately.**

## What this fixes

Sessions ended on their own roughly one `JWT_EXPIRATION_TIME` after sign-in
(`1h` on the prod stack) and the user had to log in again. Four causes, all of
which surfaced as the same 401 from `POST /api/auth/refresh`, which clients
treat as "the session is over". Full write-up:
[`docs/auth/session-continuity.md`](../auth/session-continuity.md).

1. `refreshAccessToken` deleted the presented token, then did three more
   fallible awaits before delivering the replacement. One dropped Postgres
   connection destroyed the session permanently.
2. Rotation had no grace window, so concurrent refreshes on one cookie left
   every loser with a 401.
3. `AuthGuard`/`PublicAuthGuard` answered a failed permission lookup (Redis or
   Postgres) with a 401 / a silent downgrade to anonymous.
4. No `trust proxy`, so the 20/min refresh throttle was one bucket shared by
   the whole fleet behind Traefik.

## ⚠️ Read before deploying: migration drift

**This branch's `prisma/migrations/` is one migration behind the production
database.** `20260824120000_split_plain_paper_by_cassette` (from `a4b90d6`) was
applied to prod on 2026-08-25 and the 2026-09-01 rollback rolled **images, not
the database** — so the schema is still ahead of this code.

- This hotfix **adds no migration of its own** (it reuses the existing
  `revoked` and `expiresAt` columns), specifically so it does not compound
  this.
- The extra applied migration is additive and the code here never reads the new
  columns, so the running app is unaffected.
- `migrate deploy` in `_deploy.yml` runs `prisma migrate status || true` first
  and then applies *pending* migrations. Confirm from the job log that it
  reports nothing pending and does not fail on the migration it can see in the
  database but not on disk. **If it errors, stop** — do not force anything;
  the correct fix is to land this branch on `main` (where that migration
  exists) and deploy from there.

## Pre-deploy

- [ ] `npm ci && npx jest` — 1789 tests, 60 suites, all green on this branch.
- [ ] `npx tsc --noEmit` — clean.
- [ ] Confirm `JWT_EXPIRATION_TIME` on the prod stack. It is `1h` in the local
      `.env`; the examples say `15m`. Whatever it is, it is now only the
      *access token's* lifetime and no longer bounds the session.
- [ ] Confirm the hop count. `app.set('trust proxy', 1)` assumes exactly one
      proxy (Traefik, per `docker/docker-compose.app.yml`). If anything else
      terminates in front of it (Cloudflare proxying `api.printobd.com`, an
      ALB), the number must match or the throttle key is wrong again.

## Deploy

- [ ] Merge to `main` or run `Deploy production` from this branch — note the
      prod workflow's guard refuses anything that is not `main`, so this must
      go through `main` (which also resolves the drift above).
- [ ] Approve the `production` Environment gate.
- [ ] Watch the "Migrate the database" step (see the warning above).
- [ ] `/health` green.

## Post-deploy verification

- [ ] Sign in to the dashboard, leave it idle past `JWT_EXPIRATION_TIME`, then
      click something. Expected: one `POST /api/auth/refresh` → 200, the page
      works, **no login screen**.
- [ ] Hard-reload a dashboard page with several panels right after the access
      token expires, so multiple refreshes go out at once. Expected: all of
      them 200; at most a `Refresh token N was already rotated by a concurrent
      refresh` line at log level `log`. None of them may 401.
- [ ] Log out. Expected: the next refresh 401s immediately — the grace window
      must not keep a logged-out session alive.
- [ ] Change a password, then try to refresh with the old cookie. Expected:
      401 immediately.
- [ ] Deactivate a test user (`PATCH /api/user/:id/status`). Expected: their
      next refresh 401s immediately.
- [ ] `SELECT count(*) FROM "RefreshToken"` before and a day later — rows are
      no longer deleted on rotation, so confirm the per-user purge in
      `createToken` is keeping the table flat rather than growing one row per
      refresh.

## Watch in the logs

- `Access token refresh failed with a non-auth error:` at **error** level with
  a stack — new. This is the line that was invisible before; if it appears, the
  underlying fault (almost certainly Neon) is now the thing to chase, and the
  session survives it.
- Any 5xx from `AuthGuard` — also new, and intentional. Previously these were
  401s. A cluster of them means Redis or Postgres is unhealthy, not that users
  are unauthenticated.

## Rollback

`Rollback` workflow, stack `prod`, tag `prod-b4c12f5` — the same tag running
today. No schema change to undo.

## Follow-ups (on `main`, not here)

- `replacedByTokenId` / `rotatedAt` on `RefreshToken`, so the grace window can
  hand back the *same* successor instead of minting a second live token. Needs
  a migration, which is why it is not in a hotfix.
- Rotate the Neon credentials in the local `.env` — they are in plaintext and
  were read during this investigation.
- The live prod issue that caused the 2026-09-01 rollback ("cannot print
  multiple pages") is still unfixed on `main` and is untouched by this branch.
