# Deploy checklist — stuck Prisma migration advisory lock (2026-08-15)

## What happened
`Deploy production` (run `31882429037`, commit `85e7f8e` on `main`) failed at
the "Migrate the database" step with `P1002`. The top-level message
("database server was reached but timed out") is misleading — the real cause
was in the `Context:` line:

```
Timed out trying to acquire a postgres advisory lock (SELECT pg_advisory_lock(72707369)).
Timeout: 10000ms.
```

`prisma migrate status` succeeded and reported the schema up to date; only
`migrate deploy`'s advisory lock acquisition failed. A manual re-run 9
minutes later failed again in ~22s, hitting the same 10s lock wait — this
rules out a one-off Neon cold-start and means some other session was/is
holding the lock on the `neondb` database behind
`ep-fancy-river-azjtckfn.c-3.ap-southeast-1.aws.neon.tech` continuously.

## Root cause (unresolved as of this writing)
Not yet confirmed. Prisma derives the advisory lock ID from the database
name, so *any* other process connected to this same Neon database while
mid-migration will block a deploy's `migrate deploy`. Two things need
checking by hand (require access this agent didn't have — GitHub secrets and
direct production DB queries are both blocked from automated tooling here):

1. **Stuck session on Neon.** Connect with `psql` using the *unpooled*
   `DIRECT_URL` (not `-pooler` — that endpoint fans sessions across a shared
   pool and won't show the true holder) and run:
   ```sql
   SELECT pid, mode, granted FROM pg_locks WHERE locktype = 'advisory';
   SELECT pid, state, wait_event_type, wait_event,
          now() - query_start AS running_for, now() - state_change AS since_change,
          left(query, 140) AS query
   FROM pg_stat_activity WHERE datname = 'neondb' ORDER BY query_start;
   ```
   If a session is holding `pg_advisory_lock(72707369)` (or is otherwise
   idle/stuck for an unreasonable time), clear it with
   `SELECT pg_terminate_backend(<pid>);` immediately before re-running the
   deploy.

2. **dev/prod DIRECT_URL mix-up.** In GitHub → repo Settings → Environments,
   compare the `dev` and `production` Environments' `DIRECT_URL` secrets. If
   they point at the same Neon project, a `dev` deploy running around the
   same time as a `prod` deploy will collide on this exact lock. Also
   reconcile `deploy/deploy.config.ps1`'s `dev`/`prod` `DIRECT_URL` values
   (`ep-solitary-dew-a1nu6ysv` / `ep-divine-heart-a1v4falw`), which don't
   match the `ep-fancy-river-azjtckfn` host actually used in CI — several
   commented-out older `DATABASE_URL` lines in the local `.env` suggest the
   Neon project was recreated/rotated at some point, and the local script's
   config may be stale from before that.

## What was fixed here
`.github/workflows/_deploy.yml` ("Migrate the database" step) and
`deploy/deploy.ps1` (stage 6, Migrate) both now retry `prisma migrate deploy`
up to 3 times, 15s apart, instead of failing outright on the first advisory
lock timeout. This only helps with *short-lived* contention (e.g. two
legitimate deploys overlapping by a few seconds) — it will not unblock a
permanently stuck lock, which still needs step 1 above.

## Before the next prod deploy
- [ ] Run the `pg_locks` / `pg_stat_activity` queries above against the prod
      Neon database and terminate any stale session holding the advisory
      lock.
- [ ] Confirm `dev` and `production` GitHub Environments have distinct
      `DIRECT_URL` secrets pointing at different Neon projects.
- [ ] Update `deploy/deploy.config.ps1`'s `DIRECT_URL` values if they're
      stale, so the local `deploy:dev` / `deploy:prod` scripts target the
      same databases CI does.
- [ ] Re-run the deploy (`gh run rerun 31882429037` or push a no-op commit)
      and confirm "Migrate the database" goes green.
