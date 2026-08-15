# Deploy checklist — Redis read-through cache

Branch: `feat/redis-read-through-cache`

## TL;DR

| Question | Answer |
|---|---|
| Database migration? | **No.** `prisma/schema.prisma` and `prisma/migrations/` are untouched. |
| New env vars? | Two, **both optional** — the app boots correctly without them. |
| New infrastructure? | **No.** Redis already runs in both stacks. |
| Compose change? | Comment only. No Redis restart, no memory change. |
| Rollback | `CACHE_ENABLED=false` + restart. No code revert, no data to clean up. |

---

## 1. Database — nothing to do

No schema change, no migration, no seed change. `prisma migrate deploy` has
nothing new to apply. Confirm before deploying if you want:

```bash
git diff main --stat -- prisma/     # expect: no output
```

Every cached value is derived from tables that already exist. Nothing is
persisted to Postgres that was not persisted before.

---

## 2. Environment variables — both optional, both worth setting anyway

| Key | Default if unset | What it does |
|---|---|---|
| `REDIS_CACHE_DB` | `1` | Logical Redis db for cached reads. Validator **rejects `0`** — that is BullMQ's. Legal range 1–15. |
| `CACHE_ENABLED` | on | Kill switch. Only the literal string `false` disables the cache. |

**The app boots and behaves correctly with neither key set.** They are in
`OPTIONAL_NUMERIC` / `OPTIONAL_OTHER` in `src/config/env.validation.ts`, so
`render-env.sh`'s validation pass will not complain about their absence.

**Set them anyway, before you deploy.** The reason is `CACHE_ENABLED`: it is the
rollback lever, and during an incident you want to *edit* a parameter that
already exists, not create one under pressure and hope you got the name right.

### How (per `docs/parameter-store.md`)

Nobody edits a file on the instance. One parameter per key:

```
/printobd/dev/REDIS_CACHE_DB    = 1
/printobd/dev/CACHE_ENABLED     = true
/printobd/prod/REDIS_CACHE_DB   = 1
/printobd/prod/CACHE_ENABLED    = true
```

1. AWS console → **Systems Manager → Parameter Store** → create the four
   parameters above (String, not SecureString — neither is a secret).
2. GitHub → **Actions → Apply env** → stack `dev`, mode `diff-only`. Read the
   log: it prints which *keys* changed and runs `env.validation.ts` over the new
   set. Nothing is written yet.
3. Run again with mode `apply`.
4. Repeat for `prod` (this waits on reviewer approval).

A deploy applies current parameters too — `roll.sh` calls `render-env.sh` before
touching a container — so if you prefer, create the parameters and let the
deploy in step 3 pick them up in one pass.

---

## 3. Redis — unchanged, and deliberately so

`docker/docker-compose.app.yml` has a comment change only. The `redis-server`
line is byte-identical to `main`, so **compose will not recreate the redis
container** and there is no restart window in this deploy.

An earlier draft raised `--maxmemory` 256mb → 512mb as "cheap headroom". That
was wrong for this host and the reasoning is worth keeping:

`maxmemory` is a **ceiling, not an allocation** — raising it reserves nothing.
But the instance has **2 GB total** and runs *both* stacks: dev and prod each
carry an api, a worker (`mem_limit: 1g`) and their own Redis. Raise the ceiling
and Redis is *permitted* to grow past what the host can survive, at which point
the kernel OOM killer fires before Redis ever reaches its own limit.

That is a strictly worse failure. Redis hitting `maxmemory` under `noeviction`
rejects a write — visible, contained, and surfaced as a failed enqueue you can
find in the logs. The OOM killer picks its own victim: possibly the api
mid-request, the worker mid-conversion, or Redis itself with its AOF buffer
unflushed. **On a small host the lower ceiling is the safer setting, not the
stingier one.**

There is ample room at 256mb: job payloads are ids and object keys, retention is
bounded (`removeOnComplete` in `payment-verification.queue.ts`), and this cache
adds well under a megabyte — capped by construction, since every key carries a
TTL and is scoped to a bounded thing (one config row, one channel, one shop).
Worst case is roughly 200 keys.

`--maxmemory-policy noeviction` is unchanged. **Do not "fix" it to an eviction
policy** — this instance is primarily a job queue, and LRU eviction would
silently drop payment-verification and file-process jobs.

Worth a look while you are on the box anyway, given 2 GB:

```bash
free -m
docker stats --no-stream
```

If memory is tight, the observability stack (`docker-compose.obs.yml` —
Grafana, Loki, Alloy) is the heaviest thing there and is unrelated to this
change.

---

## 4. Deploy

Normal pipeline, nothing special:

- **dev**: Actions → **Deploy dev**
- **prod**: Actions → **Deploy prod** (reviewer approval)

`roll.sh` renders env from Parameter Store, pulls the image, recreates the
stack, and the workflow polls `https://<API_HOST>/health` — restoring
`.env.<stack>.bak` and rolling back if health does not go green.

**Deploy to dev first and leave it for a poll cycle.** The device check-in
interval is 900s by default, so a real fleet check-in takes up to 15 minutes to
exercise the fleet-control and release caches.

---

## 5. Verify on dev

### 5a. The cache is actually alive and on the right db

```bash
docker exec -it redis-dev sh
redis-cli -a "$REDIS_PASSWORD" --no-auth-warning INFO keyspace
```

Expect **db0** (BullMQ + the permissions cache) and **db1** (this cache).

```bash
redis-cli -a "$REDIS_PASSWORD" --no-auth-warning -n 1 DBSIZE
```

- A number in the low hundreds → healthy.
- **`0` after real traffic** → the cache is silently not populating. Almost
  certainly a serialization failure: a `bigint` in a cached payload makes
  `JSON.stringify` throw *inside* `CacheService.wrap`, which catches it and
  falls back to the database — so responses stay correct and nothing looks
  broken. Check the API logs for `Cache read failed`.
- **Thousands and climbing** → a key is unbounded. Stop and find it before
  prod; that is the one failure mode that can hurt the job queue.

Every data key must have a TTL:

```bash
redis-cli -a "$REDIS_PASSWORD" --no-auth-warning -n 1 --scan --pattern 'cache:*' | head
redis-cli -a "$REDIS_PASSWORD" --no-auth-warning -n 1 TTL <one-of-those-keys>
```

`-1` (no expiry) on anything other than a `...:version` counter is a bug.

### 5b. The reprint test — the acceptance criterion

This is the one that matters. The hazard the whole design is built around is a
shop marking a job printed, polling again, still seeing it, and **running it a
second time on real paper**.

1. `GET /api/print-order/my-printer-orders` as a printer account — note the jobs.
2. `POST /api/print-order/update-status` moving one order to `PRINTED`.
3. `GET /api/print-order/my-printer-orders` **immediately**.
4. The order must be **gone**. Not in 10 seconds — on that request.

Repeat ~20 times. If it ever reappears, set `CACHE_ENABLED=false` and stop.

### 5c. The rest

| Check | Expect |
|---|---|
| Pay for an order | Appears in the shop queue on the next poll |
| Cancel an order | Disappears from the customer's view; queue unaffected (a cancellable order was never in it) |
| Report progress from a device | Shop sees updated progress / `NEEDS_ATTENTION` next poll |
| `PATCH /api/printer/:id` → `OFFLINE` | Queue empties on the next poll, not 60s later |
| `POST /api/printer/:id/paper` | `storedPages` still decrements correctly (untouched by caching) |
| Activate a rate card | `GET /api/pricing/rate-card` shows new prices on the next request |
| Create an order | Still priced from the **uncached** `getActiveCard` |
| Flip `killSwitch` in SQL | Manifest reflects it within ~30s |
| `GET /api/auth/me` | Response body byte-identical to before (3 queries → 1) |
| Deactivate a user | Loses access immediately, not after 60s |

Watch `used_memory_human` through all of it:

```bash
redis-cli -a "$REDIS_PASSWORD" --no-auth-warning INFO memory | grep used_memory_human
```

---

## 6. If something goes wrong

```
/printobd/<stack>/CACHE_ENABLED = false
```

then **Actions → Apply env** → `apply`. Every `wrap` becomes a direct database
read and behaviour reverts to exactly what it was before. No code rollback, no
deploy, nothing to clean up in Redis (the keys expire on their own).

That single flag is the reason `CACHE_ENABLED` exists — reach for it first and
diagnose afterwards.

---

## 7. What is in this branch

Two commits, deliberately separate:

1. **`Revoke a deactivated user's permissions immediately, not eventually`** —
   a security fix, independent of the cache work. `UserService.updateStatus` and
   `remove` never invalidated the permissions cache, so a deactivated or deleted
   user kept passing `RequirePermissionGuard` for up to 60s on their still-valid
   access token. **This one can be cherry-picked and shipped on its own** if you
   want it out ahead of the cache.

2. **The cache layer** — `src/lib/cache/`, applied to the shop order queue
   (polled every 10s per shop — the headline win), fleet control, printer
   identity, the public rate card, and latest-release-per-channel. Plus
   `GET /auth/me` collapsed from three overlapping user joins into one.

Not cached, on purpose, and each with a test asserting it stays that way:
`PricingService.getActiveCard()` (the money path) and `GET /auth/me` (the
ground-truth read).

**Status:** 1734 tests pass, clean typecheck, clean build, all enforced coverage
thresholds met.

**Not verified from a dev machine** — do these on dev:
- Runtime DI boot against live Redis and Postgres.
- §5b, the reprint test.
