# Print-order — caching

This module owns exactly one cache namespace, `queue`, and deliberately keeps
several other reads out of it. Back to the [index](./README.md).

The general design — `CacheService`, versioned namespaces, fail-open, the
`noeviction` constraint, the bounded-key discipline — is
[`docs/caching.md`](../../caching.md). This page is only what print-order does.

---

## 1. Why the queue is cached at all

`GET /my-printer-orders` is polled roughly **every 10 seconds per shop** by the
Go print client, forever, whether or not there is work. It is the
highest-volume read in the app and the overwhelming majority of those requests
return the same list they returned last time.

The query behind it is not cheap: a paginated `findMany` with three nested
relations plus a `count`, filtered on a `some` clause over `PaymentTransaction`.

---

## 2. What is cached

`print-order.service.ts:867`:

```
namespace: queue
scope:     printer.id                       ← per shop, not global
id:        p<safePage>:l<safeLimit>
TTL:       CACHE_TTL_SECONDS.printerQueue = 10s   (cache.constants.ts:29)
Redis:     db 1 (DEFAULT_CACHE_DB), CacheService's own client
key:       cache:queue:<printerId>:v<version>:p1:l10
```

**Scoped per printer** so one shop marking a job printed does not throw away
every other shop's cached queue (`cache.service.ts:21`).

**Keyed on the *clamped* page and limit, never the raw query params.** `1`,
`1.0`, `01` and `1e0` are four distinct strings and would mint four keys for one
page. Against a Redis running `noeviction` for the BullMQ job queue, an unbounded
key space is a **denial of service on payments**, not merely a wasteful cache —
so the bound is structural, not incidental (`:862`). `clampPaging` (`:183`) also
caps `limit` at `MAX_PAGE_SIZE = 100`.

**The cached value is the response body, not a Prisma row.**
`loadPrinterOrdersPage` (`:886`) is split out precisely so the flattening and
mapping happen *inside* the loader — nothing downstream depends on a row
surviving a JSON round trip, where `Decimal` and `Date` both come back as
strings (which is what the client receives either way).

> If you ever put a `BigInt` in this payload, `JSON.stringify` **throws**, the
> `CacheService` swallows it, and the only symptom is a cache that never
> populates while every request pays for a failed Redis round trip on top of the
> query it was meant to save. Watch the `unwritable` counter in the summary line.

---

## 3. Invalidation sites

**The TTL is a backstop, not the correctness mechanism.** Freshness comes from
the version bump at each write that can change what work a shop is holding.

The hazard is concrete and expensive: if a shop marks a job `PRINTED` and the
next poll still lists it, **the shop reprints it** — real paper, real money, an
annoyed customer. A 10-second TTL alone leaves a window for exactly that
(`:110`).

| Site | File | When | Guard |
|---|---|---|---|
| `updateStatuses` | `print-order.service.ts:1096` | after the batch commits | none — the batch changed something by construction |
| `reportProgress` | `print-order.service.ts:1170` | after the progress upsert | none |
| `PaymentsService.promoteOrder` | `payments.service.ts:651` | after `AWAITING_PAYMENT → RECEIVED` | **only if `count > 0`** — a replayed callback must not churn the shop's cache |

All three run **after the write, never inside the transaction**. Inside it, a
rollback would invalidate for nothing and — worse — a concurrent poll could
repopulate the cache from the pre-commit snapshot and pin the stale list for a
full TTL (`:118`, `cache.service.ts:220`).

### The progress-report trade

`progress` is embedded in the cached queue page, so a `NEEDS_ATTENTION` report —
the jam the shop is supposed to walk over and clear — would otherwise sit
invisible behind a stale page. That was the whole point of putting progress in
that payload.

The cost: **the cache turns over on every device tick while a job is actively
printing.** That is the correct trade. The hit rate that matters is the idle shop
polling every 10s and getting the same list back, which is the overwhelming
majority of these requests (`:1166`).

### `cancel` bumps nothing, on purpose

Only an `AWAITING_PAYMENT` order can be cancelled, and the queue is `RECEIVED` +
`SUCCESS`. A cancellable order was never in that list. The comment at `:749`
records the condition under which that stops being true — if `cancel` ever
accepts a paid order, add `printerId` to its `select` and bump after the
transaction.

### Paper refills bump nothing either

`PrinterService.addPaper`/`addBannerPaper` (`printer.service.ts:149`, `:167`) do
not invalidate anything. Correct: paper counts appear nowhere in the queue
payload, and the placement check reads them live.

---

## 4. The OFFLINE bypass

`findPrinterOrders` returns the empty page for an `OFFLINE` printer **before**
reaching the cache (`:855`):

```ts
if (printer.state === 'OFFLINE') {
  return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
}
```

Three separate reasons, all in the source comment:

1. **An empty page rather than a 403** — the client polls this on a loop, and a
   printer being out of service is a normal state to poll during, not an error to
   retry against.
2. **Returned early rather than folded into `where`** — that filter is the
   contract for "what work exists" and is asserted verbatim in the specs; a state
   clause buried in it would make both harder to read.
3. **Not routed through the cache**, and this is the load-bearing one: `state`
   lives in the **`printer`** namespace, so bringing a machine back online bumps
   `printer` but **not** `queue`. A cached empty page would keep the shop's queue
   empty for a further TTL after it came back.

`DRAINING` does *not* bypass anything — that state exists precisely so a closed
shop can still finish the work people already paid for.

---

## 5. Debugging

`CacheService` logs one summary line per active namespace per minute
(`cache.service.ts:274`):

```
cache ns=queue hits=812 misses=41 hitRate=95.2% redisDown=0 unwritable=0 window=60s
```

| Reading | Means |
|---|---|
| `hitRate` near 0 with `misses` climbing | either every write is bumping (a job is actively printing — expected) or the value is unwritable |
| `unwritable > 0` | the payload does not survive `JSON.stringify` — a `BigInt` crept into the projection |
| `redisDown > 0` | Redis unreachable; every read fell through to Postgres. Correctness unaffected, latency is not |
| no `ns=queue` line at all | nobody polled, or `CACHE_ENABLED=false` |

Per-operation lines are available with `CACHE_DEBUG=true`
(`HIT queue[3]/p1:l10`).

**To force a refresh** without a write: `INCR cache:queue:<printerId>:version` in
Redis db 1. Never `FLUSHDB` — db 1 is shared with the other namespaces and db 0
is the BullMQ queue.

**Fail-open everywhere.** Every Redis failure falls through to the loader
(`cache.service.ts:177`), and `invalidate` swallows its own errors
(`cache.service.ts:237`) because the caller's write already succeeded. A cache
outage costs latency and up to one TTL of staleness, never a 500.

---

## 6. The other namespace this module reads

`printer` — `DeviceIdentityService.resolvePrinterIdentity(userId)`
(`device-identity.service.ts:74`), 60s, invalidated by `PrinterService` on
create/update/remove (`printer.service.ts:50`, `:125`, `:187`).

`findPrinterOrders` (`:837`) and `updateStatuses` (`:958`) both start from it
rather than a bare `findUnique`: it is the single hottest incidental query in the
app and none of the three fields it returns change between polls.

> **`storedPlainPages`/`storedBannerPages` are deliberately absent from that
> projection and must stay absent.** They live on the same row but are
> decremented inside the status transaction here, so a cached copy would be wrong
> within seconds — and would invite a future caller to trust it. The paper counts
> have exactly one correct source and it is not that method
> (`device-identity.service.ts:67`). `updateStatuses` reads them inside its own
> transaction, where it is correct.

---

## 7. What this module deliberately does not cache

| Read | Why it stays uncached |
|---|---|
| `PricingService.getActiveCard()` in `create` | Its output is **charged**, not displayed. A card five minutes stale on a price list is cosmetic; five minutes stale at checkout is a customer billed the wrong amount. The public read (`getActiveCardPublic`) *is* cached — the split is deliberate (`pricing.service.ts:122`) |
| The paper-availability aggregate (`:476`) | It decides whether to take money for a job. A stale figure over-accepts orders that then stall at `OUT_OF_PAPER` |
| `Printer.storedPlainPages` / `storedBannerPages` | see §6 |
| `findMine`, `findOne`, `findAll` | Human-paced reads, owner-scoped, and each would need its own per-owner namespace and invalidation story for no measured benefit |
| The `Print`/`FileProcess` lookups in `create` | Read-then-write correctness; they exist to refuse an order |

---

Next: [troubleshooting.md](./troubleshooting.md) · [testing.md](./testing.md) ·
back to the [index](./README.md).
