# Migration rules

## Naming (hardening-plan.md #41)
Six early migrations are named `..._init` and are unreadable from the folder
listing alone — that history is already applied and is not worth rewriting
(renaming an applied migration invalidates its checksum, see #39). Going
forward, every new migration must have a descriptive suffix that says what it
changes, e.g. `20260728050000_user_login_lockout`, not `init`/`update`/`fix`.
Stage 2 of `deploy.ps1` fails the build if a migration folder added on the
current branch still matches the generic pattern.

## Expand/contract only (hardening-plan.md #42)
`deploy.ps1` rolls back the *image* on a failed health check (stage 10), never
the database — there is no `migrate down`. That means every migration must be
additive and tolerated by both the new code and the previous release's code:

- Add columns/tables nullable or with a default; never add a required column
  in the same release that starts writing it.
- Never rename or drop a column/table in the release that stops using it —
  drop it one release later, once nothing can roll back to code that still
  reads it.
- Adding an enum value and using it in the same transaction fails on Postgres
  (`unsafe use of new value of enum type`) — split into two migrations, as
  `20260728030000_print_order_awaiting_payment_status` /
  `20260728040000_print_order_default_awaiting_payment` did.

## Idempotency (hardening-plan.md #43)
Stage 4 of `deploy.ps1` runs `prisma migrate deploy` twice and `prisma db
seed` twice against the same throwaway database, asserting both are no-ops
the second time. A migration that mutates data outside `CREATE`/`ALTER`
(a backfill `UPDATE`, for example) must be written so re-running it changes
nothing — guard it with a `WHERE` clause that only matches rows the backfill
hasn't touched yet, the way
`20260728020000_file_process_private_object_key`'s backfill does.

## Drift (hardening-plan.md #40)
Stage 2 of `deploy.ps1` runs
`prisma migrate diff --from-migrations --to-schema-datamodel --exit-code`,
which fails the build if `schema.prisma` and the applied migration history
have diverged — the bug in #39 (`"PaymentTransaction"` in a migration vs.
`@@map("payment_transaction")` in the schema) is exactly what this catches
before it reaches Neon.
