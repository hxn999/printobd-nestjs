# Print-order — testing

What already proves the module works, and what you must add when you change it.
Back to the [index](./README.md).

---

## 1. The suites

| File | Lines | Covers |
|---|---|---|
| `src/printing/print-order/print-order.service.spec.ts` | 2009 | The big one. Sixteen describe blocks — see [§2](#2-the-map-of-print-orderservicespects) |
| `src/printing/print-order/print-order.controller.spec.ts` | 96 | That every route is guarded, that the route *set* is exactly the expected one, and that the cross-tenant listing needs a permission and not just a session |
| `src/printing/print-order/order-serial.service.spec.ts` | 123 | `DD-100` for the first order of a printer's day, counting up, per-printer independence, idempotency, the concurrent-numbering yield, a missing order |
| `src/printing/print/print.service.spec.ts` | 141 | The mirrored owner/printer/visible filters, the page clamp, and that `PRINT_SELECT` never selects `fileKey`/`fileUrl` |
| `src/printing/print/print.controller.spec.ts` | 76 | Same guard shape as above |
| `src/lib/cost.spec.ts` | — | The pure pricing function: tiers, page ranges, N-up, the odd-duplex-side rule, `sheetsForPrint` |
| `src/printing/pricing/pricing.service.spec.ts` | 503 | Card resolution, activation, and the cached-vs-uncached read split |
| `src/access-control.spec.ts` | — | **Every registered route is classified and reachable only as classified**, plus real tenant-isolation queries |
| `src/payments/payments.service.spec.ts` | — | `promoteOrder`, the amount cross-check, session reuse, settlement |

These are pure unit tests with an in-memory Prisma and mocked dependencies; no
services need to be running.

---

## 2. The map of `print-order.service.spec.ts`

Worth knowing where to add a case rather than growing a new block.

| Block | Line | What it pins |
|---|---|---|
| `create` | 184 | Born `AWAITING_PAYMENT`, the gateway url is returned, a failed session fails the request, files must be `DONE` |
| `create — order pricing` | 230 | Platform fee **once per order**, the rounded-sum cross-check, one card read per order, the card's rates and not a compiled-in default, `rateCardId` recorded, 503 when pricing is unavailable, never a 0 Tk print |
| `create — ownership` | 418 | The stamp, that body-supplied `userId`/`anonId` are ignored, the pre-DB refusal, the scoped file lookup, the 404 for a foreign file, the session (not a caller-named id) reaching payments |
| `create — printer preconditions` | 506 | 404 not FK failure, the no-operator 400, the unscoped catalogue lookup |
| `create — printer state` | 554 | ONLINE accepted; DRAINING vs OFFLINE distinguished; **state reported before paper**; refused before the expensive work |
| `create — paper stock` | 639 | Both counts frozen separately, the inclusive reserve, sheets-not-sides for duplex, committed-but-undeducted subtraction, empty tray, the message's numbers, never a negative spare |
| `create — banner paper stock` | 764 | The independent pool, its own reserve, its own committed sum, **and that plain is checked before banner** |
| `create — file preconditions` | 842 | Already-ordered files, missing ids named without saying whose, one unprocessed file failing the whole order |
| `create — payment session failure` | 912 | The order row survives, stays unfulfillable, and the gateway error is not leaked |
| `cancel` | 955 | Deletes and names released files, owner-scoped 404, all three refusals, the row lock against a concurrent init |
| `read paths are owner-scoped` | 1057 | `findMine` for user/guest/nobody, the ignored `anonId`, the page clamp, `findOne`'s two branches, no printer branch for a guest |
| `findPrinterOrders — printer state` | 1124 | OFFLINE withholds, DRAINING does not |
| `findPrinterOrders` | 1165 | Paid-and-unprinted only, **queue caching** (scope, clamped key, no caching of the OFFLINE page), no re-sending printed work, the gateway record never reaching the shop, progress carried |
| `updateStatuses` | 1281 | Every refusal, the guard travelling into the write, the mid-batch rollback, the post-commit cache bump, SENT not walkable back, idempotent equal ranks, **`paper deduction`** (1488) |
| `CreatePrintOrderDto validation` | 1775 | Empty/missing/oversized `prints`, `pagesPerSlide` bounds, and that `userId`/`anonId` are not properties |
| `reportProgress` | 1888 | The paid+printer scoping, the 404 that writes nothing, the cache bump, that `PrintOrder.status` is never written, counters, upsert, reason clearing, defaults, device resolution |

Two assertions deserve calling out because they are structural rather than
behavioural:

- **`'does not accept userId or anonId on the create DTO'`** (`:1858`) reads
  `class-validator`'s metadata storage to prove the properties do not exist. This
  is the regression test for `docs/hardening-plan.md` #7.
- **`'does not expose AWAITING_PAYMENT as a status a printer may set'`**
  (`:1877`) pins gate 1 of the four described in
  [domain-rules §1](./domain-rules.md#1-the-lifecycle).

The suite asserts on **the exact `data`/`where` Prisma is handed**, because that
is where both the payment gating and the ownership scoping live (spec header,
`:43`).

---

## 3. `access-control.spec.ts` — the one that catches new mistakes

Print-order's routes are classified at `:153`–`:218`:

| Classification | Routes |
|---|---|
| `auth` | `my-printer-orders`, `update-status`, `:id/progress` |
| `session` | `create`, `my-prints`, `:id` (GET), `:id` (DELETE) |
| `{ permission: 'PRINT_ORDER_READ' }` | `findAll` |

**A new controller or handler that is not classified fails the suite.** That is
the mechanism stopping an unguarded route from shipping. It also runs real
tenant-isolation queries against fixture rows (`:1080` onwards for print-order),
so "guest B cannot read guest A's order" is answered by a query returning
nothing, not by an assertion that a filter object was constructed — including the
case `GET /my-prints?anonId=<someone else's>` (`:1112`), which must be ignored.

---

## 4. What to test when you change X

| Change | Add or update |
|---|---|
| Anything in the create validation sequence | the matching `create — …` block, and check the *order* of checks is still asserted (`'reports the state, not the paper'`, `'checks the plain pool before the banner pool'`) |
| The price formula | `cost.spec.ts` first — it is the pure function — then `create — order pricing` for the fee-once and rounded-sum properties |
| `platformFee` or `rateCardId` handling | `'adds the platform fee once per order, not once per print'`, `'records which rate card priced the order'` |
| Paper maths | `create — paper stock` **and** `create — banner paper stock` **and** `updateStatuses › paper deduction` — the acceptance check and the deduction must stay in step |
| The exactly-once guard | `'claims the order by its deduction timestamp, not by its status'`, `'does not deduct twice when the client re-reports a printed order'`, `'deducts only once across PRINTED then SENT'` |
| `STATUS_RANK` / `reachableFrom` | `'carries the forward-only guard into the write itself'`, `'does not let SENT be walked back to RECEIVED by the guard alone'`, `'allows a repeat of the current status…'` |
| Batch semantics | the four `'is all-or-nothing when …'` cases |
| Anything touching the queue cache | `findPrinterOrders › queue caching` (scope + clamped key + the un-cached OFFLINE page) and `'retires the printer's cached queue once the batch commits'` |
| Progress reporting | `reportProgress`, especially `'never writes PrintOrder.status'` and `'clears the attention reason when the printer recovers'` |
| Any response projection | `'never hands the gateway record to the shop'` and `print.service.spec.ts:122` (`'never selects the R2 object key'`) |
| The serial | `order-serial.service.spec.ts` — keep the concurrency case and the idempotency case |
| Owner scoping anywhere | the `read paths are owner-scoped` block **and** the mirrors in `print.service.spec.ts`, **and** `access-control.spec.ts` |
| A new route | classify it in `access-control.spec.ts`, and update `'has the routes under test and no others'` in the controller spec |
| A DTO field | `CreatePrintOrderDto validation`; if it is an ownership field, the metadata assertion at `:1858` should stop you |

---

## 5. Test doubles worth knowing

- **`src/test/cache-test-double.ts`** — `fakeCacheService()` (used here) records
  `wrap`/`invalidate` calls and runs the loader, so the queue-caching tests can
  assert on the **key** as well as the result. `passThroughCacheProvider` in the
  same file is the module-level variant. Pass-through rather than auto-mocked
  precisely because `wrap()` returning `undefined` surfaces far from its cause.
- **The `RATE_CARD` fixture** (`print-order.service.spec.ts:30`) reproduces the
  card seeded by `prisma/seed.ts` — which is itself the constant that used to
  live in `src/lib/cost.ts` — so the expected totals still mean what they meant
  when the card was compiled in. If you change the seed, change this and expect
  arithmetic churn.
- **`src/test/in-memory-prisma.ts`** — real fixture rows and real query semantics
  for the subset used. This is what makes `access-control.spec.ts`'s isolation
  assertions meaningful rather than structural.
- `PaymentsService`, `DeviceIdentityService` and `PricingService` are mocked per
  suite; the prisma double is hand-rolled inside the spec.

---

## 6. Manual verification

The two checks that reproduce the expensive failures without waiting:

**The reprint guard.** Poll `my-printer-orders` for a shop with a `RECEIVED`
paid order, `POST /update-status` it to `PRINTED`, then poll again immediately.
The order must be gone from the very first subsequent poll — not 10 seconds
later. A stale page here means the post-commit `invalidateQueue` did not run or
Redis rejected the `INCR`.

**The exactly-once deduction.** Note `Printer.storedPlainPages`, mark an order
`PRINTED`, then send the *same* batch again, then move it to `SENT`. The stock
must move exactly once, by exactly `plainSheetsRequired`, and
`paperDeductedAt` must be stamped once.

---

Back to the [index](./README.md).
