# RBAC Permission Codes

This is the full list of permission codes seeded into the database by
[`prisma/seed.ts`](../prisma/seed.ts). Codes are verbose (no abbreviations)
to avoid the kind of collision described in `hardening-plan.md` #21, where
short codes for two different modules (`PR_R`/`PR_W`) accidentally matched.

Each code follows the pattern `MODULE_ACTION`, where `ACTION` is `READ`,
`WRITE`, or `READ_WRITE`. Holding `MODULE_READ_WRITE` implies both
`MODULE_READ` and `MODULE_WRITE` — this is enforced at request time by
[`RequirePermissionGuard`](../src/auth/require-permission.guard.ts), not by
seeding three separate grants.

## Codes

| Code | Module | Description |
|---|---|---|
| `PRINTING_POINT_READ` | Printing Point | Read printing points |
| `PRINTING_POINT_WRITE` | Printing Point | Write printing points |
| `PRINTING_POINT_READ_WRITE` | Printing Point | Read and write printing points |
| `PRINTER_READ` | Printer | Read printers |
| `PRINTER_WRITE` | Printer | Write printers |
| `PRINTER_READ_WRITE` | Printer | Read and write printers |
| `VARSITY_READ` | Varsity | Read varsity |
| `VARSITY_WRITE` | Varsity | Write varsity |
| `VARSITY_READ_WRITE` | Varsity | Read and write varsity |
| `PAYMENT_READ` | Payment | Read payments |
| `PAYMENT_WRITE` | Payment | Write payments |
| `PAYMENT_READ_WRITE` | Payment | Read and write payments |
| `USER_READ` | User | Read users |
| `USER_WRITE` | User | Write users |
| `USER_READ_WRITE` | User | Read and write users |
| `PRINT_ORDER_READ` | Print Order | Read print orders |
| `PRINT_ORDER_WRITE` | Print Order | Write print orders |
| `PRINT_ORDER_READ_WRITE` | Print Order | Read and write print orders |
| `PRINT_READ` | Print | Read prints |
| `PRINT_WRITE` | Print | Write prints |
| `PRINT_READ_WRITE` | Print | Read and write prints |
| `ROLE_READ` | Role | Read roles |
| `ROLE_WRITE` | Role | Write roles |
| `ROLE_READ_WRITE` | Role | Read and write roles |
| `PERMISSION_READ` | Permission | Read permissions |
| `PERMISSION_WRITE` | Permission | Write permissions |
| `PERMISSION_READ_WRITE` | Permission | Read and write permissions |
| `FILE_PROCESS_READ` | File Process | Read all file processes (cross-tenant) |
| `FILE_PROCESS_WRITE` | File Process | Write all file processes (cross-tenant) |
| `FILE_PROCESS_READ_WRITE` | File Process | Read and write all file processes (cross-tenant) |
| `RELEASE_READ` | Release | Read device releases and fleet inventory |
| `RELEASE_WRITE` | Release | Promote releases to a channel or rollout percentage |
| `RELEASE_READ_WRITE` | Release | Read and promote device releases |
| `PRICING_READ` | Pricing | Read rate cards and pricing history |
| `PRICING_WRITE` | Pricing | Create, edit and activate rate cards |
| `PRICING_READ_WRITE` | Pricing | Read and manage rate cards |
| `FEEDBACK_READ` | Feedback | Read all customer feedback (cross-tenant) |
| `FEEDBACK_WRITE` | Feedback | Manage customer feedback |
| `FEEDBACK_READ_WRITE` | Feedback | Read and manage customer feedback |

`FILE_PROCESS_READ`/`_WRITE`/`_READ_WRITE` grant cross-tenant access to the
entire corpus of customer files, not just one user's — grant sparingly.

`RELEASE_WRITE` is closer to deploy access than to a data permission: it gates
`PATCH /api/devices/releases/:version`, which decides what code every unattended
shop machine runs next. It is deliberately *not* satisfiable by
`RELEASE_REGISTRY_TOKEN`, the credential CI uses to register a build — see
[`modules/devices/README.md`](modules/devices/README.md).

`PRICING_WRITE` sits in the same category. Activating a rate card decides what
every subsequent customer is charged, so it is closer to `RELEASE_WRITE` than to
`PRINTER_WRITE` — grant it to about as few people. Reading the *active* card
needs no permission at all (`GET /api/pricing/rate-card` is public, carrying
prices only); `PRICING_READ` gates the version history, which additionally shows
who changed a price and why. See
[`modules/pricing/api-contract/README.md`](modules/pricing/api-contract/README.md).

`FEEDBACK_READ` is cross-tenant in the same way `FILE_PROCESS_READ` is: it is
every customer's own words about their orders, not one person's. The write side
needs no permission at all — customers submit through `PublicAuthGuard`, guests
included — so `FEEDBACK_WRITE` currently gates nothing and exists only to keep
the triad whole for `RequirePermissionGuard`'s `X_READ_WRITE` split. See
[`modules/feedback/api-contract/README.md`](modules/feedback/api-contract/README.md).

**`RELEASE_READ` gates the fleet read side**, which is two routes:
`GET /api/devices/releases` (what is registered, and what each build is set to)
and `GET /api/devices` (which machines exist and what they are running). It was
seeded ahead of those routes and guarded nothing for a long time; it does now.

Two things about it are deliberate. It is split from `RELEASE_WRITE` because
seeing which build is on which channel is not the same authority as deciding it
— the dashboard's release table should be readable by people who cannot ship.
And `GET /api/devices` returns the **whole fleet**, not the caller's own
printers: it exists to populate the device allowlist on a release, and a
machine a release manager cannot see is a machine they cannot canary. That
makes `RELEASE_READ` a fleet-wide inventory grant, not a tenant-scoped one, so
grant it accordingly.

## Super Admin role

The seed also creates a `Super Admin` role (`code: SUPER_ADMIN`) holding
every permission above. Re-run `prisma db seed` after adding new
permissions to keep it in sync — it queries all `Permission` rows at seed
time rather than hardcoding a list, so newly added codes are picked up
automatically.

## Adding a new permission

1. Add a `{ code, description, module }` entry to the `data` array in
   `prisma/seed.ts`, following the `MODULE_ACTION` naming pattern.
2. Add the corresponding row to the table above.
3. Reference the code in a controller via `@RequirePermissions('CODE')`.
4. Re-run `prisma db seed` — `Super Admin` picks up the new code
   automatically, and `skipDuplicates` keeps the seed idempotent.
